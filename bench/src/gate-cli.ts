/** bun src/gate-cli.ts stamp <G0|G1|G2|G3> [pass|fail]  |  bun src/gate-cli.ts show */
import { existsSync, readFileSync } from "node:fs";
import { stamp } from "./gates";
import { gateOpts } from "./run";
const [cmd, gate, res] = process.argv.slice(2);
if (cmd === "stamp") { stamp(gate, res !== "fail", gateOpts()); console.log(`stamped ${gate} ${res ?? "pass"}`); }
else console.log(existsSync(gateOpts().file) ? readFileSync(gateOpts().file, "utf8") : "{}");
