// jsdom has no matchMedia, so components render the phone layout (lib/media.ts). A test of the
// tablet or desktop layout gives the window a width first and takes it away afterwards.
export function setViewportWidth(width: number) {
  window.matchMedia = (query: string): MediaQueryList => {
    const min = /min-width:\s*(\d+)px/.exec(query)
    return {
      matches: min ? width >= Number(min[1]) : false, media: query, onchange: null,
      addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {},
      dispatchEvent: () => false,
    }
  }
}

export function resetViewport() {
  // @ts-expect-error jsdom's window has no matchMedia of its own
  delete window.matchMedia
}
