export const inject = ['webServer']

export function apply(ctx) {
  ctx.effect(() => ctx.webServer.tapIndex(html => html
    .replace(/<title>.*?<\/title>/s, '<title>Smart-Ontology</title>')
    .replace(/<link\b[^>]*\brel="icon"[^>]*>/g, '')
    .replace('</head>', '<link rel="icon" type="image/png" href="plugins/@smart-ontology/brand/assets/mark.png">\n</head>')))
}
