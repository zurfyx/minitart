// What scrolls sideways can be scrolled by the keyboard: an element with `data-scrolls` takes the
// focus, under that name, while it is wider inside than out, and only then. A browser that gives
// such an element the focus by itself needs no script; Safari does not.
const scrolls = new ResizeObserver((entries) => {
  for (const { target } of entries) {
    const element = target as HTMLElement;
    if (element.scrollWidth > element.clientWidth) {
      element.tabIndex = 0;
      element.setAttribute('role', 'group');
      element.setAttribute('aria-label', element.dataset.scrolls!);
    } else {
      for (const name of ['tabindex', 'role', 'aria-label']) element.removeAttribute(name);
    }
  }
});

for (const element of document.querySelectorAll('[data-scrolls]')) scrolls.observe(element);
