// MCP server process for tests: real stdio loop, fake core as the daemon-down fallback.
import { runMcpServer } from "../../src/index.ts";
import { fakeCore } from "../../../daemon/test/fakes.ts";

const home = process.env.HIFZ_HOME!;
await runMcpServer({ home, openCore: () => fakeCore(home, process.env.FAKE_PROJ ?? "/tmp/hifz-demo") });
