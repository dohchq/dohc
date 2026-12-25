// Leaving for another page. A test stands in for these, since its browser can't leave one.
export const navigate = {
  to: (href: string) => window.location.assign(href),
  replace: (href: string) => window.location.replace(href),
};
