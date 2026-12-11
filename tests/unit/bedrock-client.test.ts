import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_BEDROCK_REGION,
  decodeJsonBody,
  resolveBedrockRegion,
} from "../../src/services/bedrockClient";

test("resolveBedrockRegion defaults to us-east-1 when BEDROCK_REGION is unset", () => {
  assert.equal(resolveBedrockRegion({}), DEFAULT_BEDROCK_REGION);
  assert.equal(DEFAULT_BEDROCK_REGION, "us-east-1");
});

test("resolveBedrockRegion uses BEDROCK_REGION when set", () => {
  assert.equal(resolveBedrockRegion({ BEDROCK_REGION: "us-west-2" }), "us-west-2");
});

test("resolveBedrockRegion lowercases the region name", () => {
  assert.equal(resolveBedrockRegion({ BEDROCK_REGION: "US-WEST-2" }), "us-west-2");
  assert.equal(resolveBedrockRegion({ BEDROCK_REGION: " Eu-Central-1 " }), "eu-central-1");
});

test("resolveBedrockRegion trims whitespace and ignores blank values", () => {
  assert.equal(resolveBedrockRegion({ BEDROCK_REGION: "  eu-central-1 " }), "eu-central-1");
  assert.equal(resolveBedrockRegion({ BEDROCK_REGION: "   " }), DEFAULT_BEDROCK_REGION);
});

test("resolveBedrockRegion accepts the shapes AWS region names come in", () => {
  for (const region of ["ap-southeast-2", "us-gov-west-1", "il-central-1", "ap-northeast-3"]) {
    assert.equal(resolveBedrockRegion({ BEDROCK_REGION: region }, assert.fail), region);
  }
});

test("resolveBedrockRegion ignores a value that is not a region name and warns", () => {
  for (const value of ["us_west_2", "us-west", "uswest2", "https://bedrock-runtime.us-west-2.amazonaws.com", "us-west-2a"]) {
    const warnings: string[] = [];
    assert.equal(
      resolveBedrockRegion({ BEDROCK_REGION: value }, (message) => warnings.push(message)),
      DEFAULT_BEDROCK_REGION,
      `BEDROCK_REGION=${value}`
    );
    assert.equal(warnings.length, 1, `BEDROCK_REGION=${value}`);
    assert.ok(warnings[0].includes(JSON.stringify(value)), warnings[0]);
    assert.match(warnings[0], /Using us-east-1\./);
  }
});

test("resolveBedrockRegion does not warn when BEDROCK_REGION is unset or blank", () => {
  assert.equal(resolveBedrockRegion({}, assert.fail), DEFAULT_BEDROCK_REGION);
  assert.equal(resolveBedrockRegion({ BEDROCK_REGION: "  " }, assert.fail), DEFAULT_BEDROCK_REGION);
});

const encode = (text: string) => new TextEncoder().encode(text);

test("decodeJsonBody parses a JSON response body", () => {
  assert.deepEqual(decodeJsonBody(encode('{"embedding":[1,2]}'), "model-x"), { embedding: [1, 2] });
});

test("decodeJsonBody names the model when the body is missing or blank", () => {
  for (const body of [undefined, encode(""), encode("  \n")]) {
    assert.throws(() => decodeJsonBody(body, "model-x"), /empty response body for model-x/);
  }
});

test("decodeJsonBody names the model when the body is not JSON", () => {
  assert.throws(
    () => decodeJsonBody(encode("<html>Service Unavailable</html>"), "model-x"),
    /model-x that is not valid JSON/
  );
});
