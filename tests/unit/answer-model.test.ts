import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_ANSWER_MODEL_ID, resolveAnswerModelId } from "../../src/services/bedrock";

test("resolveAnswerModelId uses the default when ANSWER_MODEL_ID is unset or blank, without a warning", () => {
  assert.equal(resolveAnswerModelId({}, assert.fail), DEFAULT_ANSWER_MODEL_ID);
  assert.equal(resolveAnswerModelId({ ANSWER_MODEL_ID: "  " }, assert.fail), DEFAULT_ANSWER_MODEL_ID);
});

test("resolveAnswerModelId accepts Anthropic model IDs, inference profiles and ARNs", () => {
  for (const id of [
    "anthropic.claude-3-5-haiku-20241022-v1:0",
    "us.anthropic.claude-3-5-sonnet-20241022-v2:0",
    "arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-3-5-sonnet-20241022-v2:0",
    "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc123",
  ]) {
    assert.equal(resolveAnswerModelId({ ANSWER_MODEL_ID: id }, assert.fail), id);
  }
});

test("resolveAnswerModelId trims surrounding whitespace", () => {
  assert.equal(
    resolveAnswerModelId({ ANSWER_MODEL_ID: " anthropic.claude-3-5-haiku-20241022-v1:0\n" }, assert.fail),
    "anthropic.claude-3-5-haiku-20241022-v1:0"
  );
});

test("resolveAnswerModelId ignores a non-Anthropic model and warns, naming the value", () => {
  for (const value of ["amazon.nova-pro-v1:0", "meta.llama3-70b-instruct-v1:0", "claude 3", "anthropic. claude"]) {
    const warnings: string[] = [];
    assert.equal(
      resolveAnswerModelId({ ANSWER_MODEL_ID: value }, (message) => warnings.push(message)),
      DEFAULT_ANSWER_MODEL_ID,
      value
    );
    assert.equal(warnings.length, 1, value);
    assert.ok(warnings[0].includes(JSON.stringify(value)), warnings[0]);
  }
});
