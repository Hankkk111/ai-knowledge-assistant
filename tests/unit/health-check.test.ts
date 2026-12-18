import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(__dirname, "../../scripts/health-check.sh");
// Ansible copies this file onto the EC2 host and runs it after each deploy.
const ANSIBLE_SCRIPT = join(__dirname, "../../infra/ansible/roles/app/files/health-check.sh");

describe("infra/ansible health-check.sh", () => {
  // The deployed copy previously fell behind fixes made to scripts/, so the
  // post-deploy check behaved differently from the one CI runs.
  test("is identical to scripts/health-check.sh", () => {
    assert.equal(
      readFileSync(ANSIBLE_SCRIPT, "utf8"),
      readFileSync(SCRIPT, "utf8"),
      "copy scripts/health-check.sh to infra/ansible/roles/app/files/ after editing it"
    );
  });
});

// Argument handling: both cases exit before the script makes any HTTP
// request, so no server is needed.
function run(...args: string[]) {
  return spawnSync("bash", [SCRIPT, ...args], { encoding: "utf8" });
}

describe("scripts/health-check.sh arguments", () => {
  test("--help prints usage and exits 0", () => {
    const result = run("--help");
    assert.equal(result.status, 0);
    assert.match(result.stdout, /Usage:.*--remote-service/);
  });

  test("an unknown argument exits 2 instead of skipping checks", () => {
    const result = run("--remote-services");
    assert.equal(result.status, 2);
    assert.match(result.stderr, /Unknown argument: --remote-services/);
    assert.doesNotMatch(result.stdout + result.stderr, /All checks passed/);
  });

  for (const value of ["85%", "abc", "0", "101", "-5", " 90"]) {
    test(`DISK_THRESHOLD_PERCENT=${JSON.stringify(value)} exits 2 before any check runs`, () => {
      const result = spawnSync("bash", [SCRIPT], {
        encoding: "utf8",
        env: { ...process.env, DISK_THRESHOLD_PERCENT: value },
      });
      assert.equal(result.status, 2);
      assert.match(result.stderr, /DISK_THRESHOLD_PERCENT must be a whole number from 1 to 100/);
      assert.doesNotMatch(result.stdout, /Checking/);
    });
  }
});

// Builds a PATH with only the tools the script needs, minus `missing` (which
// may also be a tool that is not in the list, such as systemctl), so tests
// behave the same on hosts that do have the missing tool installed.
function pathWithout(missing: string): string {
  const dir = mkdtempSync(join(tmpdir(), "health-check-path-"));
  for (const tool of ["curl", "date", "mktemp", "rm", "grep", "sed", "head", "tr", "wc", "df", "awk"]) {
    if (tool === missing) continue;
    const found = spawnSync("bash", ["-c", `command -v ${tool}`], {
      encoding: "utf8",
      env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
    }).stdout.trim();
    if (found) symlinkSync(found, join(dir, tool));
  }
  return dir;
}

// Resolved up front: the children's PATH below no longer contains bash.
const BASH = spawnSync("bash", ["-c", "command -v bash"], { encoding: "utf8" }).stdout.trim();

describe("scripts/health-check.sh without curl", () => {
  test("reports that curl is missing instead of HTTP 000", () => {
    const path = pathWithout("curl");
    try {
      const result = spawnSync(BASH, [SCRIPT], {
        encoding: "utf8",
        env: { ...process.env, PATH: path, BASE_URL: "http://127.0.0.1:9" },
      });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /FAIL: curl not found; install curl to check http:\/\/127\.0\.0\.1:9\/health/);
      assert.doesNotMatch(result.stderr, /command not found|HTTP 000/);
    } finally {
      rmSync(path, { recursive: true, force: true });
    }
  });
});

describe("scripts/health-check.sh --remote-service without systemd", () => {
  test("reports that systemctl is missing instead of a blank service status", () => {
    const path = pathWithout("systemctl");
    try {
      const result = spawnSync(BASH, [SCRIPT, "--remote-service"], {
        encoding: "utf8",
        env: { ...process.env, PATH: path, BASE_URL: "http://127.0.0.1:9" },
      });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /FAIL: systemctl not found; --remote-service must be run on the host/);
      assert.doesNotMatch(result.stderr, /command not found|is not active/);
    } finally {
      rmSync(path, { recursive: true, force: true });
    }
  });
});

// Runs the script against a local server whose /health answers with `body`.
// Like the API, anything but exactly /health gets a 404. `baseUrlSuffix` is
// appended to BASE_URL (e.g. a trailing slash); `env` adds variables.
async function runAgainst(
  body: string,
  status = 200,
  baseUrlSuffix = "",
  env: Record<string, string> = {}
) {
  const server = createServer((req, res) => {
    if (req.url !== "/health") {
      res.writeHead(404, { "Content-Type": "application/json" }).end('{"error":"not found"}');
      return;
    }
    res.writeHead(status, { "Content-Type": "application/json" }).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    // Async spawn: spawnSync would block the event loop and the server could
    // never answer the script's request.
    const child = spawn("bash", [SCRIPT], {
      env: { ...process.env, ...env, BASE_URL: `http://127.0.0.1:${port}${baseUrlSuffix}` },
    });
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    return { code, output };
  } finally {
    server.close();
  }
}

describe("scripts/health-check.sh /health check", () => {
  test("passes for the compact body the API sends", async () => {
    const { code, output } = await runAgainst('{"status":"ok"}');
    assert.equal(code, 0, output);
  });

  test("passes when the body has whitespace around the colon", async () => {
    const { code, output } = await runAgainst('{ "status": "ok" }');
    assert.equal(code, 0, output);
  });

  test("accepts a DISK_THRESHOLD_PERCENT override, including one with a leading zero", async () => {
    for (const value of ["90", "090", "100"]) {
      const { code, output } = await runAgainst('{"status":"ok"}', 200, "", {
        DISK_THRESHOLD_PERCENT: value,
      });
      assert.equal(code, 0, output);
    }
  });

  test("ignores trailing slashes on BASE_URL", async () => {
    const { code, output } = await runAgainst('{"status":"ok"}', 200, "//");
    assert.equal(code, 0, output);
    assert.match(output, /Checking http:\/\/127\.0\.0\.1:\d+\/health \.\.\./);
  });

  test("ignores whitespace around BASE_URL, including after a trailing slash", async () => {
    const { code, output } = await runAgainst('{"status":"ok"}', 200, "/ \n");
    assert.equal(code, 0, output);
    assert.match(output, /Checking http:\/\/127\.0\.0\.1:\d+\/health \.\.\./);
  });

  test("fails when the body reports another status", async () => {
    const { code, output } = await runAgainst('{"status": "degraded"}');
    assert.equal(code, 1);
    assert.match(output, /did not report status=ok/);
  });

  test("quotes the body on one line when it reports another status", async () => {
    const { code, output } = await runAgainst('{"status":\n"degraded"}');
    assert.equal(code, 1);
    assert.match(output, /\(got: \{"status": "degraded"\}\)/);
  });

  test("cuts a long body down to a short preview in the failure message", async () => {
    const page = `<html>${"x".repeat(5000)}</html>`;
    const { code, output } = await runAgainst(page);
    assert.equal(code, 1);
    assert.match(output, new RegExp(`\\(got: <html>x{194}\\.\\.\\.\\)`));
    assert.doesNotMatch(output, /<\/html>/);
  });

  test("fails with HTTP 000 when nothing is listening", async () => {
    // Bind and release a port so the request is refused rather than hanging.
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise<void>((resolve) => server.close(() => resolve()));

    const child = spawn("bash", [SCRIPT], {
      env: { ...process.env, BASE_URL: `http://127.0.0.1:${port}` },
    });
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));

    assert.equal(code, 1, output);
    // curl prints "000" itself on a connection failure; the fallback must not
    // append a second one ("000000").
    assert.match(output, /returned HTTP 000 \(expected 200\)/);
    assert.doesNotMatch(output, /All checks passed/);
  });

  test("fails on a non-200 response", async () => {
    const { code, output } = await runAgainst('{"status":"ok"}', 503);
    assert.equal(code, 1);
    assert.match(output, /returned HTTP 503/);
  });

  test("quotes the error body of a non-200 response", async () => {
    const { code, output } = await runAgainst('{"message":\n"Internal server error"}', 502);
    assert.equal(code, 1);
    assert.match(
      output,
      /returned HTTP 502 \(expected 200; body: \{"message": "Internal server error"\}\)/
    );
  });

  test("cuts a long error body down to a short preview", async () => {
    const { code, output } = await runAgainst(`<html>${"x".repeat(5000)}</html>`, 503);
    assert.equal(code, 1);
    assert.match(output, new RegExp(`body: <html>x{194}\\.\\.\\.\\)`));
  });
});
