// Reads chat templates out of GGUF files (header only) and prints one line per distinct template:
//   TEMPLATE <tab> source <tab> base64(text)
// Used by the harvest-templates workflow to add official templates to the known library.
import { resolveTargets, openTarget } from "../dist/node/index.js";
import { scanSource } from "../dist/core/index.js";

const seen = new Set();
for (const arg of process.argv.slice(2)) {
  const [input, max] = arg.split("@");
  try {
    const targets = (await resolveTargets(input, { hfToken: process.env.HF_TOKEN })).slice(0, Number(max ?? 1));
    for (const t of targets) {
      const r = await scanSource(openTarget(t));
      if (r.error) console.log(`ERROR\t${t.display}\t${r.error}`);
      for (const tpl of r.templates) {
        if (seen.has(tpl.sha256)) continue;
        seen.add(tpl.sha256);
        console.log(`TEMPLATE\t${t.display}#${tpl.key}\t${Buffer.from(tpl.text).toString("base64")}`);
      }
    }
  } catch (e) {
    console.log(`ERROR\t${input}\t${e.message}`);
  }
}
