const { buildSync } = require("esbuild");
const { copyFileSync, mkdirSync } = require("node:fs");
const path = require("node:path");
const out = path.resolve(__dirname, "../../extension/vendor");
mkdirSync(out, { recursive: true });
buildSync({
  absWorkingDir: __dirname, entryPoints: ["entry.js"], outfile: path.join(out, "decoder.js"),
  bundle: true, minify: true, format: "iife", target: "chrome116",
  banner: { js: "/* Mediabunny 1.66.8, MPL-2.0. Source: https://registry.npmjs.org/mediabunny/-/mediabunny-1.66.8.tgz | Build: dev/decoder */" },
});
copyFileSync(path.join(__dirname, "node_modules/mediabunny/LICENSE"), path.join(out, "Mediabunny-LICENSE.txt"));
