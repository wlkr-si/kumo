export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname === '/api/health') return Response.json({ ok: true })
    return env.ASSETS.fetch(request)
  },
}
