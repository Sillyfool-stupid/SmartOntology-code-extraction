"""Joern snapshot/graph transport and deterministic RDF output. No model calls here."""
import hashlib
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'workbench' / 'engines'))
from runtime import semantic
from rdflib import Graph, Literal, URIRef, RDF, RDFS, OWL, XSD
from rdflib.util import from_n3

LANGUAGES = {
    'c': ({'.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hxx'}, 'c2cpg.sh'),
    'java': ({'.java'}, 'javasrc2cpg'),
    'javascript': ({'.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs'}, 'jssrc2cpg.sh'),
    'python': ({'.py'}, 'pysrc2cpg'),
}
EXCLUDED = {'.git', '.dsh', '.venv', 'venv', 'node_modules', 'dist', 'build', 'coverage', '__pycache__', '.cache'}
EDGES = {'ast': {'AST', 'CONDITION'}, 'cfg': {'CFG'}, 'cpg': {'AST', 'CONDITION', 'CFG', 'CALL', 'REF', 'EVAL_TYPE', 'INHERITS_FROM', 'ARGUMENT', 'RECEIVER', 'REACHING_DEF', 'CDG'}}

def digest(data):
    return hashlib.sha256(data).hexdigest()

def write_json(path, data):
    pending = path.with_suffix(path.suffix + '.pending')
    pending.write_text(json.dumps(data, ensure_ascii=False), encoding='utf-8')
    pending.replace(path)

def invoke(args, root, log):
    with log.open('w', encoding='utf-8') as stream:
        subprocess.run(args, cwd=root, stdout=stream, stderr=subprocess.STDOUT, check=True, timeout=1800)

def prepare(r):
    root, repo = Path(r['root']), Path(r['repository']).resolve()
    root.mkdir(parents=True, exist_ok=True)
    source = root / 'source'
    marker = root / 'prepared.json'
    if marker.exists():
        return json.loads(marker.read_text(encoding='utf-8'))
    extensions, frontend = LANGUAGES[r['language']]
    manifest_path = root / 'source-manifest.json'
    if manifest_path.exists():
        manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
        for f in manifest:
            if digest((source / f['file']).read_bytes()) != f['hash']:
                raise ValueError('源码快照已变化，不能续跑')
    else:
        source.mkdir(exist_ok=True)
        manifest = []
        total = entries = 0
        for directory, names, files in os.walk(repo, followlinks=False):
            names[:] = sorted(n for n in names if n.lower() not in EXCLUDED and not (Path(directory) / n).is_symlink())
            for name in sorted(files):
                entries += 1
                if entries > 100000:
                    raise ValueError('源码扫描超过 100000 项，请缩小仓库范围')
                original = Path(directory) / name
                if original.is_symlink() or original.suffix.lower() not in extensions:
                    continue
                content = original.read_bytes()
                total += len(content)
                if len(content) > 4 * 1024**2 or total > 256 * 1024**2 or len(manifest) >= 10000:
                    raise ValueError('源码超过单文件 4MiB / 总计 256MiB / 10000文件上限，请缩小范围')
                content.decode('utf-8-sig')  # fail explicitly on unsupported encoding
                relative = original.relative_to(repo).as_posix()
                target = source / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(content)
                manifest.append({'file': relative, 'hash': digest(content), 'bytes': len(content)})
        if not manifest:
            raise ValueError('仓库中没有所选语言的 UTF-8 源文件')
        write_json(manifest_path, manifest)
    joern = Path(os.environ['JOERN_HOME'])
    cpg = root / 'cpg.bin'
    if not cpg.exists():
        pending = root / 'cpg.pending.bin'
        args = [str(joern / frontend), str(source), '--output', str(pending)]
        if r['language'] == 'c':
            args += ['--enable-file-content', '--include-comments', '--log-problems']
        invoke(args, root, root / 'parse.log')
        if not pending.is_file() or not pending.stat().st_size:
            raise ValueError('Joern 没有生成有效 CPG，请检查 parse.log')
        pending.replace(cpg)
    exported = root / 'graph'
    if not (exported / 'export.json').exists():
        invoke([str(joern / 'joern'), '--script', str(Path(__file__).with_name('export.sc')),
                '--param', f'cpgFile={cpg}', '--param', f'output={exported}'], root, root / 'export.log')
    db = sqlite3.connect(root / 'graph.sqlite')
    db.executescript('DROP TABLE IF EXISTS nodes; DROP TABLE IF EXISTS edges; CREATE TABLE nodes(id TEXT PRIMARY KEY,label TEXT,file TEXT,line INTEGER,data TEXT); CREATE TABLE edges(src TEXT,dst TEXT,label TEXT); CREATE INDEX nf ON nodes(file,line); CREATE INDEX es ON edges(src); CREATE INDEX ed ON edges(dst);')
    with (exported / 'nodes.jsonl').open(encoding='utf-8') as stream:
        for line in stream:
            n = json.loads(line); p = n['properties']
            filename = str(p.get('FILENAME', '')).replace('\\', '/')
            prefix = str(source).replace('\\', '/') + '/'
            if filename.startswith(prefix): filename = filename[len(prefix):]
            clean = {k: v for k, v in p.items() if k in {'NAME','FULL_NAME','SIGNATURE','METHOD_FULL_NAME','TYPE_FULL_NAME','LINE_NUMBER','LINE_NUMBER_END','IS_EXTERNAL','DISPATCH_TYPE','CONTROL_STRUCTURE_TYPE'}}
            db.execute('INSERT INTO nodes VALUES (?,?,?,?,?)', (str(n['id']), n['label'], filename, int(p.get('LINE_NUMBER') or 0), json.dumps(clean, ensure_ascii=False)))
    with (exported / 'edges.jsonl').open(encoding='utf-8') as stream:
        for line in stream:
            e = json.loads(line)
            if e['label'] in EDGES[r['view']]: db.execute('INSERT INTO edges VALUES (?,?,?)', (str(e['src']), str(e['dst']), e['label']))
    dangling = db.execute('SELECT count(*) FROM edges e LEFT JOIN nodes s ON e.src=s.id LEFT JOIN nodes d ON e.dst=d.id WHERE s.id IS NULL OR d.id IS NULL').fetchone()[0]
    if dangling: raise ValueError('结构图含悬空引用')
    db.commit()
    files = []
    packs_dir = root / 'packs'; packs_dir.mkdir(exist_ok=True)
    for ordinal, f in enumerate(manifest):
        lines = (source / f['file']).read_text(encoding='utf-8-sig').splitlines(keepends=True)
        chunks, text, first, size = [], '', 1, 0
        def add(last):
            if not text.strip(): return
            nodes = [{'id': row[0], 'label': row[1], **json.loads(row[2])} for row in db.execute('SELECT id,label,data FROM nodes WHERE file=? AND line BETWEEN ? AND ? ORDER BY line,id LIMIT 40', (f['file'], first, last))]
            ids = [n['id'] for n in nodes]
            edges = []
            if ids:
                marks = ','.join('?' for _ in ids)
                edges = [{'src': x[0], 'dst': x[1], 'label': x[2]} for x in db.execute(f'SELECT src,dst,label FROM edges WHERE src IN ({marks}) AND dst IN ({marks}) LIMIT 80', ids+ids)]
            chunks.append({'ordinal': len(chunks)+1, 'text': text, 'locator': f"{f['file']}，第 {first}–{last} 行", 'file': f['file'], 'start': first, 'end': last, 'nodes': nodes, 'edges': edges})
        for number, line in enumerate(lines, 1):
            # Byte budget is deliberately conservative for unknown model tokenizers.
            pieces = []
            piece = ''
            for char in line:
                if len((piece+char).encode('utf-8')) > 3500:
                    pieces.append(piece); piece = ''
                piece += char
            if piece: pieces.append(piece)
            for piece in pieces:
                if text and size + len(piece.encode('utf-8')) > 3500:
                    add(number-1 if len(pieces)==1 else number); text='';size=0;first=number
                if not text: first=number
                text += piece; size += len(piece.encode('utf-8'))
        add(len(lines))
        dest = packs_dir / f'{ordinal:05}.json'
        write_json(dest, {'records': chunks})
        files.append({'file': f['file'], 'path': str(dest), 'packs': len(chunks), 'hash': f['hash']})
    stats = {'files': len(files), 'packs': sum(f['packs'] for f in files), 'nodes': db.execute('SELECT count(*) FROM nodes').fetchone()[0], 'edges': db.execute('SELECT count(*) FROM edges').fetchone()[0], 'view': r['view'], 'language': r['language'], 'coverage': '全部纳入范围的 UTF-8 源码；固定依赖目录排除，不自动应用 .gitignore；未解析符号保留源码并在图中可能缺失'}
    if stats['nodes'] == 0: raise ValueError('Joern 导出了空图')
    db.close()
    result = {'files': files, 'stats': stats, 'root': str(root)}
    write_json(marker, result)
    return result

def render(r):
    g = Graph()
    if r['mode'] == 'render-schema':
        items = r['items']; known = {i['id']: i for i in items}
        for i in items:
            s = semantic.ident(i['id'])
            g.add((s, RDF.type, {'class': OWL.Class, 'relation': OWL.ObjectProperty, 'field': OWL.DatatypeProperty}[i['kind']]))
            g.add((s, RDFS.label, Literal(i['label'])))
            g.add((s, RDFS.comment, Literal(i.get('definition', ''))))
            g.add((s, semantic.WB.module, Literal(i.get('module', 'unclassified'))))
            if i.get('sourceName'):
                g.add((s, semantic.WB.sourceName, Literal(i['sourceName'])))
            if i.get('relationType'):
                g.add((s, semantic.WB.relationType, Literal(i['relationType'])))
            if i.get('sourceType'):
                g.add((s, semantic.WB.sourceType, Literal(i['sourceType'])))
            if i.get('verificationStatus'):
                g.add((s, semantic.WB.verificationStatus, Literal(i['verificationStatus'])))
            if i.get('confidence'):
                g.add((s, semantic.WB.confidence, Literal(i['confidence'])))
            for ev in i['evidence']: g.add((s, semantic.WB.evidence, Literal(ev)))
            for key, pred in [('parent',RDFS.subClassOf),('domain',RDFS.domain),('range',RDFS.range)]:
                value = i.get(key)
                if value:
                    # A field's parent is its owning class, not a subclass relation.
                    if key == 'parent' and i['kind'] == 'field':
                        continue
                    if key != 'range' or i['kind'] != 'field':
                        if value not in known or known[value]['kind'] != 'class': raise ValueError('Schema 引用了未定义类：'+value)
                    g.add((s,pred,semantic.ident(value)))
        # Detect named inheritance cycles.
        for node in g.subjects(RDF.type, OWL.Class):
            if any(node in set(g.transitive_objects(parent,RDFS.subClassOf)) for parent in g.objects(node,RDFS.subClassOf)):
                raise ValueError('Schema 继承存在循环')
        return {'ttl':g.serialize(format='turtle'),'elements':semantic.elements(g),'anchors':r['anchors']}
    for f in r['facts']:
        row = f['row']
        g.add(tuple(from_n3(term) for term in row))
    return {'ttl':g.serialize(format='turtle'),'facts':r['facts'],'anchors':r['anchors']}

try:
    request = json.load(sys.stdin)
    result = prepare(request) if request['mode']=='prepare' else render(request)
    print(json.dumps({'result':result},ensure_ascii=False))
except Exception as error:
    print(json.dumps({'error':str(error)},ensure_ascii=False));sys.exit(1)
