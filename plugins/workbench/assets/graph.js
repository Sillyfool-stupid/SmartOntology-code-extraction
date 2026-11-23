let graphNumber = 0;
const ns = "http://www.w3.org/2000/svg";
function svg(tag, attrs) {
  const x = document.createElementNS(ns, tag);
  for (const [k, v] of Object.entries(attrs)) x.setAttribute(k, v);
  return x;
}

function classRows(items, edges, columns) {
  const pending = new Set(items.map((item) => item.id));
  const parents = new Map();
  for (const { from, to, kind } of edges) {
    if (kind !== "subclass") continue;
    if (!parents.has(from)) parents.set(from, []);
    parents.get(from).push(to);
  }
  const ordered = [];
  while (pending.size) {
    const unplaced = items.filter((item) => pending.has(item.id));
    const level = unplaced.filter((item) => !parents.get(item.id)?.some((parent) => pending.has(parent)));
    // Imported graphs can contain cycles. Lay out their remaining classes together.
    const band = level.length ? level : unplaced;
    ordered.push(...band);
    band.forEach((item) => pending.delete(item.id));
  }
  return [ordered.filter((item) => item.reference), ordered.filter((item) => !item.reference)].flatMap((group) => {
    const rowCount = Math.ceil(group.length / columns);
    return Array.from({ length: rowCount }, (_, row) =>
      group.slice(Math.floor(row * group.length / rowCount), Math.floor((row + 1) * group.length / rowCount)));
  });
}

function clippedEdge(from, to, offset, fromShape, toShape) {
  const dx = to.x - from.x, dy = to.y - from.y;
  const distance = Math.hypot(dx, dy) || 1;
  const control = { x: (from.x + to.x) / 2 - dy * offset / distance, y: (from.y + to.y) / 2 + dx * offset / distance };
  const clip = (point, shape) => {
    const x = Math.abs(control.x - point.x), y = Math.abs(control.y - point.y);
    const distance = shape === "circle" ? 59 / (Math.hypot(x, y) || 1)
      : Math.min(87 / x, 37 / y);
    const ratio = Math.min(0.9, distance);
    return { x: point.x + (control.x - point.x) * ratio, y: point.y + (control.y - point.y) * ratio };
  };
  const a = clip(from, fromShape), b = clip(to, toShape);
  return {
    path: `M${a.x},${a.y} Q${control.x},${control.y} ${b.x},${b.y}`,
    x: (a.x + 2 * control.x + b.x) / 4,
    y: (a.y + 2 * control.y + b.y) / 4 - 7,
  };
}

function shorten(text, limit) {
  const chars = Array.from(text);
  return chars.length > limit ? chars.slice(0, limit - 1).join("") + "…" : text;
}

function circlePort(point, center, radius) {
  const dx = point.x - center.x, dy = point.y - center.y;
  if (Math.abs(dx) >= Math.abs(dy)) {
    return { x: center.x + Math.sign(dx) * Math.sqrt(Math.max(0, radius ** 2 - dy ** 2)), y: point.y };
  }
  return { x: point.x, y: center.y + Math.sign(dy) * Math.sqrt(Math.max(0, radius ** 2 - dx ** 2)) };
}

function routedEdge(route, from, to, fromShape, toShape) {
  const sections = route.sections ?? [];
  if (!sections.length) return null;
  const path = sections.map(({ startPoint, bendPoints = [], endPoint }, index) => {
    const start = index === 0 && fromShape === "circle" ? circlePort(startPoint, from, 58) : startPoint;
    const end = index === sections.length - 1 && toShape === "circle" ? circlePort(endPoint, to, 58) : endPoint;
    return [start, ...bendPoints, end].map(({ x, y }, point) => `${point ? "L" : "M"}${x},${y}`).join(" ");
  }).join(" ");
  const label = route.labels?.[0];
  return { path, x: label ? label.x + label.width / 2 : (from.x + to.x) / 2,
    y: label ? label.y + label.height * 0.78 : (from.y + to.y) / 2 - 6 };
}

export function drawClassGraph(node, items, links, layout, onSelect, onSave, arranged = null) {
  node.replaceChildren();
  const width = Math.max(850, node.clientWidth), height = Math.max(530, node.clientHeight);
  const radius = 58;
  const marker = `class-arrow-${++graphNumber}`;
  node.setAttribute("viewBox", `0 0 ${width} ${height}`);
  const defs = svg("defs", {});
  const arrow = svg("marker", { id: marker, markerWidth: 9, markerHeight: 9, refX: 9, refY: 4.5, orient: "auto" });
  arrow.append(svg("path", { d: "M0 0 L9 4.5 L0 9Z", class: "so-graph-arrow" }));
  defs.append(arrow);
  const layer = svg("g", {});
  node.append(defs, layer);
  const itemById = new Map(items.map((item) => [item.id, item]));
  const shapeOf = id => itemById.get(id)?.shape ?? "circle";
  const instanceGraph = items.some(item => item.shape === "instance");
  if (instanceGraph) {
    for (const [kind, d] of [["type", "M1 1 L9 4.5 L1 8"], ["parent", "M1 1 L9 4.5 L1 8Z"]]) {
      const tip = svg("marker", { id: `${marker}-${kind}`, markerWidth: 10, markerHeight: 9, refX: 9, refY: 4.5, orient: "auto" });
      tip.append(svg("path", { d, class: `so-graph-arrow-${kind}` }));
      defs.append(tip);
    }
  }
  const positions = new Map(arranged?.children.map(({ id, x, y, width, height }) =>
    [id, { x: x + width / 2, y: y + height / 2 }]));
  const routes = new Map(arranged?.edges?.map(edge => [edge.id, edge]));
  const edgeIds = new Map(links.map((edge, index) => [edge, `edge-${index}`]));
  if (!arranged) {
    classRows(items, links, Math.max(2, Math.floor(width / (instanceGraph ? 210 : 162)))).forEach((row, y) => {
      row.forEach((item, x) => {
        const saved = layout[item.id];
        positions.set(item.id, saved && Number.isFinite(saved.x) && Number.isFinite(saved.y) ? { ...saved }
          : { x: 95 + (x + 0.5) * (width - 190) / row.length, y: 90 + y * 140 });
      });
    });
  }
  node.setAttribute("data-layout", arranged ? "automatic" : "manual");
  node.setAttribute("data-layout-direction", arranged?.layoutOptions?.["elk.direction"] ?? "manual");

  const lanes = new Map();
  for (const edge of links) {
    const key = JSON.stringify([edge.from, edge.to].sort());
    if (!lanes.has(key)) lanes.set(key, []);
    lanes.get(key).push(edge);
  }
  const edges = [];
  for (const lane of lanes.values()) lane.forEach((edge, index) => {
    if (!positions.has(edge.from) || !positions.has(edge.to)) return;
    const tip = edge.kind === "instance-of" ? `${marker}-type` : instanceGraph && edge.kind === "subclass" ? `${marker}-parent` : marker;
    const path = svg("path", { class: `so-graph-edge ${edge.kind}${edge.pending ? " pending" : ""}`,
      fill: "none", "marker-end": `url(#${tip})`, "data-from": edge.from, "data-to": edge.to,
      ...(edge.status && { "data-status": edge.status }) });
    const title = svg("title", {});
    title.textContent = edge.label + (edge.pending ? " · 待专家确认" : "");
    path.append(title);
    layer.append(path);
    const label = svg("text", { class: "so-graph-link-label", "text-anchor": "middle" });
    if (edge.kind !== "subclass") {
      label.textContent = shorten(edge.label, 28);
      layer.append(label);
    }
    const route = routes.get(edgeIds.get(edge));
    edges.push({ edge, path, label, lane: index - (lane.length - 1) / 2,
      routed: route && routedEdge(route, positions.get(edge.from), positions.get(edge.to), shapeOf(edge.from), shapeOf(edge.to)) });
  });

  const nodes = new Map();
  for (const item of items) {
    const shape = shapeOf(item.id);
    const g = svg("g", { class: `node${item.reference ? " reference" : ""}`, tabindex: 0, role: "button",
      "aria-label": `${item.kind === "flow-step" ? "流程节点 " : instanceGraph ? (shape === "instance" ? "实例 " : "类 ") : ""}${item.label}`, "aria-pressed": "false",
      "data-node-id": item.id, "data-shape": shape, ...(shape !== "instance" && { "data-class-id": item.id }),
      ...(item.focusCenter && { "data-focus-center": "true" }) });
    g.append(shape === "circle" ? svg("circle", { r: radius }) : svg("rect", { x: -86, y: -36, width: 172, height: 72, rx: 5 }));
    const title = svg("title", {});
    title.textContent = [item.label, ...item.properties].join("\n");
    g.append(title);
    const name = shape !== "instance" && item.label.length > 16
      ? item.label.replace(/^(.{1,16})\s+/, "$1\n").split("\n").slice(0, 2) : [item.label];
    const fields = item.properties.length > 2
      ? [...item.properties.slice(0, 2), `+${item.properties.length - 2} 个属性`] : item.properties;
    const rows = [...name.map((label) => [label, "so-graph-class-label"]),
      ...fields.map((label) => [label, "so-graph-property-label"])];
    if (item.reference) rows.push([instanceGraph ? "外部类" : "引用类", "so-graph-property-label"]);
    rows.forEach(([label, className], index) => {
      const text = svg("text", { class: className, "text-anchor": "middle", y: 4 + (index - (rows.length - 1) / 2) * 14 });
      text.textContent = shorten(label, shape === "instance" ? 24 : 16);
      g.append(text);
    });
    g.onpointerdown = (event) => start(event, item.id);
    g.onkeydown = (event) => {
      if (!["Enter", " "].includes(event.key)) return;
      event.preventDefault();
      onSelect(item);
    };
    g.onclick = (event) => { if (event.detail === 0) onSelect(item); };
    nodes.set(item.id, g);
    layer.append(g);
  }

  let x = 0, y = 0, scale = 1, minZoom = 0.1, drag = null;
  function render() {
    layer.setAttribute("transform", `translate(${x},${y}) scale(${scale})`);
    for (const [id, g] of nodes) {
      const point = positions.get(id);
      g.setAttribute("transform", `translate(${point.x},${point.y})`);
    }
    for (const { edge, path, label, lane, routed } of edges) {
      const from = positions.get(edge.from), to = positions.get(edge.to);
      const sign = lane < 0 ? -1 : 1;
      const loop = 106 + Math.abs(lane) * 26;
      const [anchorX, anchorY] = shapeOf(edge.from) === "instance" ? [86, 24] : [41, 41];
      const shape = routed ?? (edge.from === edge.to
        ? { path: `M${from.x + anchorX * sign},${from.y - anchorY} C${from.x + loop * sign},${from.y - 99} ${from.x + loop * sign},${from.y + 92} ${from.x + anchorX * sign},${from.y + anchorY}`,
          x: from.x + (loop - 10) * sign, y: from.y - 4 }
        : clippedEdge(from, to, lane * 48 * (edge.from < edge.to ? 1 : -1), shapeOf(edge.from), shapeOf(edge.to)));
      path.setAttribute("d", shape.path);
      label.setAttribute("x", shape.x);
      label.setAttribute("y", shape.y);
    }
  }
  function pointAt(event) {
    const point = node.createSVGPoint();
    point.x = event.clientX;
    point.y = event.clientY;
    return point.matrixTransform(node.getScreenCTM().inverse());
  }
  function start(event, id) {
    if (event.button !== 0) return;
    event.stopPropagation();
    const movingNode = id && !arranged;
    const origin = movingNode ? positions.get(id) : { x, y };
    drag = { id, movingNode, origin, pointer: pointAt(event), moved: false };
    node.setPointerCapture(event.pointerId);
  }
  node.onpointerdown = (event) => start(event, null);
  node.onpointermove = (event) => {
    if (!drag) return;
    const point = pointAt(event);
    const dx = point.x - drag.pointer.x, dy = point.y - drag.pointer.y;
    if (Math.abs(dx) + Math.abs(dy) > 4) drag.moved = true;
    if (!drag.moved) return;
    if (drag.movingNode) positions.set(drag.id, { x: drag.origin.x + dx / scale, y: drag.origin.y + dy / scale });
    else { x = drag.origin.x + dx; y = drag.origin.y + dy; }
    render();
  };
  node.onpointerup = () => {
    if (drag?.movingNode && drag.moved) {
      layout = { ...layout, [drag.id]: positions.get(drag.id) };
      onSave(layout);
    } else if (drag?.id && !drag.moved) onSelect(itemById.get(drag.id));
    drag = null;
  };
  node.onpointercancel = () => { drag = null; };
  function zoom(factor, point = { x: width / 2, y: height / 2 }) {
    const next = Math.max(minZoom, Math.min(4, scale * factor));
    x = point.x - (point.x - x) * next / scale;
    y = point.y - (point.y - y) * next / scale;
    scale = next;
    render();
  }
  node.onwheel = (event) => {
    event.preventDefault();
    zoom(Math.exp(-event.deltaY * 0.001), pointAt(event));
  };
  function fit() {
    if (arranged) {
      scale = Math.min(1.15, width / (arranged.width + 46), height / (arranged.height + 38));
      minZoom = Math.min(0.1, scale);
      x = (width - arranged.width * scale) / 2;
      y = (height - arranged.height * scale) / 2;
      render();
      return;
    }
    const points = [...positions.values()];
    if (!points.length) return;
    const xs = points.map((p) => p.x), ys = points.map((p) => p.y);
    const left = Math.min(...xs), right = Math.max(...xs), top = Math.min(...ys), bottom = Math.max(...ys);
    scale = Math.min(1.12, width / (right - left + 228), height / (bottom - top + 184));
    x = (width - (left + right) * scale) / 2;
    y = (height - (top + bottom) * scale) / 2;
    render();
  }
  fit();
  return {
    fit, zoom,
    select(id, muteUnrelated = true) {
      const neighbors = new Set([id]);
      for (const { edge, path, label } of edges) {
        const active = id === edge.from || id === edge.to;
        if (active) { neighbors.add(edge.from); neighbors.add(edge.to); }
        path.classList.toggle("active", active);
        path.classList.toggle("so-graph-muted", Boolean(muteUnrelated && id && !active));
        label.classList.toggle("so-graph-muted", Boolean(muteUnrelated && id && !active));
      }
      for (const [key, g] of nodes) {
        g.setAttribute("aria-pressed", String(id === key));
        g.classList.toggle("so-graph-muted", Boolean(muteUnrelated && id && !neighbors.has(key)));
      }
    },
  };
}
