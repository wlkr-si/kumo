# kumo.wlkr.si

One static page. The cloud is the example office as Kumo scans it, and it settles into place as you scroll. The look follows [Prism](https://board.wlkr.si/guide.md).

## Change it

From the repository root:

```sh
npm run site
npm run check
```

`npm run site` bundles `site/cloud.ts` into `site/public/cloud.js`. Everything else in `site/public` is served as it is.

To preview it with its real headers, run this from a [`wlkr-si/website`](https://github.com/wlkr-si/website) checkout:

```sh
npx --no-install wrangler dev --local --config /absolute/path/to/kumo/site/wrangler.jsonc
```

Look at it in light, dark, at phone size, with reduced motion and with JavaScript off.

## The points

`node site/points.mjs` makes `points.bin` and the smaller `points-small.bin` that phones load. Run `npm run build` first, because it reads `dist/office.kumo`. It takes the points Kumo exports, then `light.cpp` works out how much daylight reaches each one. `room.json` is the same office as boxes, from `tools/Fixture.swift`, with an open window and no ceiling.

The 1.96 m on the page is what `./kumo size` answers for the desk in the [README](../README.md) example, with its range and low confidence. If that answer changes, change the page.

The `.webp` files are stills of the same page. They show before the points arrive, and in place of them where WebGL 2 is missing. Take them again after changing how the cloud looks.

## Publish

Commit first. From the `wlkr-si/website` checkout, with the Cloudflare token in memory:

```sh
npx --no-install wrangler deploy --config /absolute/path/to/kumo/site/wrangler.jsonc
```

To undo a release, use Wrangler's `rollback` with the previous version ID.
