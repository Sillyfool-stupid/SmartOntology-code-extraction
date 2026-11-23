window.__ModuleLoader__.load({
  id: '@smart-ontology/brand',
  factory(require) {
    const { createElement } = require('react')
    const productName = 'Smart-Ontology'

    function BrandMark({ size, className }) {
      return createElement('img', {
        src: 'plugins/@smart-ontology/brand/assets/mark.png',
        width: size,
        height: size,
        className,
        alt: '',
        'data-smart-ontology-brand': '',
      })
    }

    function BrandName() {
      return createElement('span', { style: { fontWeight: 650 } }, productName)
    }

    function brandDocumentTitle() {
      // DSH writes its build-time product name when the active session changes.
      const title = document.querySelector('title')
      if (!title) return

      function update() {
        const branded = document.title.replace(/(^| — )(DeepSeek Harness|DSH Local Build)$/, `$1${productName}`)
        if (branded !== document.title) document.title = branded
      }

      const observer = new MutationObserver(update)
      observer.observe(title, { childList: true, characterData: true, subtree: true })
      update()
      return () => observer.disconnect()
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.effect(brandDocumentTitle)
        for (const [name, component] of [
          ['sidebar.brand.mark', BrandMark],
          ['sidebar.brand.name', BrandName],
          ['conversation.hero.brand.mark', BrandMark],
        ]) {
          ctx.slots.inject(name, () => ctx.slots.register({ name }, component))
        }
      },
    }
  },
})
