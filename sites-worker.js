// Sites entry point: the game is a static Vite build, so every request is
// answered from the uploaded assets (spa: true in the manifest supplies the
// index.html fallback for client-side routes).
export default {
  async fetch(request, env) {
    return env.ASSETS.fetch(request);
  },
};
