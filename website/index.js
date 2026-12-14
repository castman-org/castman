export default {
  fetch(request, env) {
    const url = new URL(request.url);
    if (url.hostname === "castman.org") {
      url.hostname = "www.castman.org";
      return Response.redirect(url.href, 301);
    }
    return env.ASSETS.fetch(request);
  },
};
