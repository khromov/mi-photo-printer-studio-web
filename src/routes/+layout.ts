// WebUSB needs the browser: render on the client only, and prerender the empty shell so the
// static adapter has an index.html to emit.
export const ssr = false;
export const prerender = true;
