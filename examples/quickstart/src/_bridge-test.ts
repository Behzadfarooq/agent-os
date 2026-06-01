import { AgentOs } from "@rivet-dev/agent-os-core";
import common from "@rivet-dev/agent-os-common";

async function main() {
  const vm = await AgentOs.create({ software: [common] });

  console.log("\n--- TEST 1: writeFile (kernel API) → cat (shell)");
  await vm.writeFile("/tmp/kernel-write.txt", "from-kernel-api");
  const r1 = await vm.exec("cat /tmp/kernel-write.txt");
  console.log("  stdout:", JSON.stringify(r1.stdout), "exit:", r1.exitCode);

  console.log("\n--- TEST 2: echo>file (shell) → readFile (kernel API)");
  await vm.exec("echo from-shell > /tmp/shell-write.txt");
  const r2 = await vm.readFile("/tmp/shell-write.txt");
  console.log("  content:", JSON.stringify(new TextDecoder().decode(r2)));

  console.log("\n--- TEST 3: writeFile → python read");
  await vm.writeFile("/tmp/py-input.txt", "hello-from-kernel");
  const r3 = await vm.exec("python3 -c \"print(open(\\\"/tmp/py-input.txt\\\").read())\"");
  console.log("  stdout:", JSON.stringify(r3.stdout), "exit:", r3.exitCode);
  if (r3.stderr) console.log("  stderr:", JSON.stringify(r3.stderr).slice(0, 200));

  console.log("\n--- TEST 4: python write → shell cat");
  const r4a = await vm.exec("python3 -c \"open(\\\"/tmp/py-out.txt\\\", \\\"w\\\").write(\\\"from-python\\\")\"");
  console.log("  py write exit:", r4a.exitCode, "stderr:", r4a.stderr.slice(0, 100));
  const r4b = await vm.exec("cat /tmp/py-out.txt");
  console.log("  cat stdout:", JSON.stringify(r4b.stdout), "exit:", r4b.exitCode);

  console.log("\n--- TEST 5: node write → shell cat (the third leg)");
  const r5a = await vm.exec("node -e \"require(\\\"fs\\\").writeFileSync(\\\"/tmp/node-out.txt\\\", \\\"from-node\\\")\"");
  console.log("  node write exit:", r5a.exitCode, "stderr:", r5a.stderr.slice(0, 100));
  const r5b = await vm.exec("cat /tmp/node-out.txt");
  console.log("  cat stdout:", JSON.stringify(r5b.stdout), "exit:", r5b.exitCode);

  console.log("\n--- TEST 6: ls /tmp from all three views");
  const t6a = await vm.exec("ls /tmp");
  console.log("  shell ls:", t6a.stdout.split(/\\s+/).filter(Boolean).sort().join(", "));
  const t6b = await vm.exec("python3 -c \"import os; print(sorted(os.listdir(\\\"/tmp\\\")))\"");
  console.log("  python ls:", t6b.stdout.trim());
  const t6c = await vm.exec("node -e \"console.log(JSON.stringify(require(\\\"fs\\\").readdirSync(\\\"/tmp\\\").sort()))\"");
  console.log("  node ls:", t6c.stdout.trim());

  await vm.dispose();
}
main().catch(e => { console.error("uncaught:", String(e?.message || e).slice(0, 300)); process.exit(1); });
