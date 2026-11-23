// Served after the local elkjs browser bundle, inside a dedicated worker.
const elk = new self.ELK({ algorithms: ['layered'] })

self.onmessage = async ({ data: { nodes, links, direction } }) => {
  try {
    const layout = await elk.layout({
      id: 'schema',
      layoutOptions: {
        'elk.algorithm': 'layered',
        'elk.direction': direction,
        'elk.edgeRouting': 'ORTHOGONAL',
        'elk.spacing.nodeNode': '30',
        'elk.spacing.componentComponent': '32',
        'elk.layered.spacing.nodeNodeBetweenLayers': '52',
        'elk.layered.spacing.edgeNodeBetweenLayers': '18',
        'elk.layered.spacing.edgeEdgeBetweenLayers': '10',
        'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
        'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
      },
      children: nodes.map(({ id, shape }) => ({ id, width: shape === 'instance' ? 172 : 116, height: shape === 'instance' ? 72 : 116 })),
      edges: links.map(({ from, to, label, kind }, index) => ({
        id: `edge-${index}`,
        sources: [from],
        targets: [to],
        ...(kind !== 'subclass' && label && { labels: [{
          text: label,
          width: Array.from(label).slice(0, 28).reduce((width, char) => width + (char.codePointAt(0) > 255 ? 11 : 6), 10),
          height: 15,
          layoutOptions: { 'elk.edgeLabels.placement': 'CENTER' },
        }] }),
      })),
    })
    self.postMessage({ layout })
  } catch {
    self.postMessage({ error: '自动布局无法完成' })
  }
}
