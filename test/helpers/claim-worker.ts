// Test helper, run as its own process: claim one slot in the table at argv[2]
// for job argv[3], and print the index it got, or "none".
import { Table } from "../../src/state/slots.ts";

const [path, job] = process.argv.slice(2);
const slot = await new Table(path!).claim({
  repo: "r",
  jobId: job!,
  cap: 3,
  ceiling: 12,
  ports: { ux_base: 5173, mock_base: 5099, stride: 100 },
});
console.log(slot ? String(slot.index) : "none");
