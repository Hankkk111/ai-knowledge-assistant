import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_PORT, describeListenError, parsePort, resolvePort } from "../../src/port";

test("resolvePort defaults to 3000 when PORT is unset or blank, without a warning", () => {
  const warnings: string[] = [];
  const warn = (message: string) => warnings.push(message);
  assert.equal(DEFAULT_PORT, 3000);
  assert.equal(resolvePort({}, warn), DEFAULT_PORT);
  assert.equal(resolvePort({ PORT: "   " }, warn), DEFAULT_PORT);
  assert.deepEqual(warnings, []);
});

test("resolvePort uses a valid PORT value", () => {
  assert.equal(resolvePort({ PORT: "8080" }), 8080);
  assert.equal(resolvePort({ PORT: " 4000 " }), 4000);
  assert.equal(resolvePort({ PORT: "65535" }), 65535);
});

test("resolvePort falls back to the default for invalid PORT values and warns", () => {
  for (const value of ["abc", "0", "65536", "-1", "3000.5", "1e3", "80abc"]) {
    const warnings: string[] = [];
    assert.equal(
      resolvePort({ PORT: value }, (message) => warnings.push(message)),
      DEFAULT_PORT,
      `PORT=${value}`
    );
    assert.equal(warnings.length, 1, `PORT=${value}`);
    assert.ok(warnings[0].includes(JSON.stringify(value)), warnings[0]);
    assert.match(warnings[0], /Using 3000\./);
  }
});

test("resolvePort does not warn about a valid PORT", () => {
  const warnings: string[] = [];
  assert.equal(resolvePort({ PORT: "8080" }, (message) => warnings.push(message)), 8080);
  assert.deepEqual(warnings, []);
});

function errnoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

test("parsePort accepts only decimal ports in 1-65535", () => {
  assert.equal(parsePort("1"), 1);
  assert.equal(parsePort(" 65535 "), 65535);
  for (const value of [undefined, "", "0", "65536", "0x1538", "1e3", "5432.0", "-1"]) {
    assert.equal(parsePort(value), undefined, `value=${value}`);
  }
});

test("describeListenError explains a port that is already in use", () => {
  assert.match(describeListenError(errnoError("EADDRINUSE"), 3000) ?? "", /Port 3000 is already in use/);
});

test("describeListenError explains a privileged port", () => {
  assert.match(describeListenError(errnoError("EACCES"), 80) ?? "", /Permission denied to listen on port 80/);
});

test("describeListenError leaves other errors to be rethrown", () => {
  assert.equal(describeListenError(errnoError("ENOTFOUND"), 3000), undefined);
});
