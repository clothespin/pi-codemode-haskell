import { expect, test } from "bun:test";
import { ScriptText, splitLine } from "../src/protocol.ts";

const frames = [
  '{"op":"emit","value":"hi"}',
  '{"op":"emit","value":{"a":[1,2,{"b":null}]}}',
  '{"args":{"n":1},"name":"echo","op":"call"}',
  '{"calls":[{"args":{},"name":"a"}],"op":"batch"}',
  '{"op":"list"}',
  '{"name":"echo","op":"describe"}',
];

test("recognizes every frame the bridge writes", () => {
  for (const line of frames) {
    const { text, frame } = splitLine(line);
    expect(text).toBe("");
    expect(frame).toEqual(JSON.parse(line));
  }
});

test("key order does not matter, key set does", () => {
  expect(splitLine('{"value":1,"op":"emit"}').frame).toBeDefined();
  expect(splitLine('{"op":"emit"}').frame).toBeUndefined();
  expect(splitLine('{"op":"emit","value":1,"extra":true}').frame).toBeUndefined();
  expect(splitLine('{"op":"call","name":"echo"}').frame).toBeUndefined();
  expect(splitLine('{"op":"list","name":"x"}').frame).toBeUndefined();
  expect(splitLine('{"op":"shutdown"}').frame).toBeUndefined();
  expect(splitLine('{"op":"constructor"}').frame).toBeUndefined();
  expect(splitLine('{"op":5,"value":1}').frame).toBeUndefined();
});

test("ordinary output is not a frame, even when it is valid JSON", () => {
  for (const line of ["hello", "", "42", "true", "null", '"quoted"', "[1,2,3]", '{"a":1}', '[{"op":"list"}]', "{", "}", "{not json}"]) {
    expect(splitLine(line)).toEqual({ text: line });
  }
});

test("recovers a frame written after text with no newline", () => {
  expect(splitLine('Loading... {"args":{},"name":"echo","op":"call"}')).toEqual({
    text: "Loading... ",
    frame: { args: {}, name: "echo", op: "call" },
  });
  expect(splitLine('x{"op":"list"}')).toEqual({ text: "x", frame: { op: "list" } });
  // The text may itself contain braces and even a lookalike that is not a whole frame.
  expect(splitLine('{"a":1}{"op":"list"}')).toEqual({ text: '{"a":1}', frame: { op: "list" } });
  expect(splitLine('{"op":"emit"} {"op":"emit","value":2}')).toEqual({
    text: '{"op":"emit"} ',
    frame: { op: "emit", value: 2 },
  });
});

test("a frame inside a string value stays part of its frame", () => {
  const line = '{"op":"emit","value":"{\\"op\\":\\"list\\"}"}';
  expect(splitLine(line)).toEqual({ text: "", frame: { op: "emit", value: '{"op":"list"}' } });
});

test("text that merely ends like a frame is left alone", () => {
  expect(splitLine('done {"op":"emit"}')).toEqual({ text: 'done {"op":"emit"}' });
  expect(splitLine('a {"op":"nope","value":1}')).toEqual({ text: 'a {"op":"nope","value":1}' });
  expect(splitLine('a {"value": 1')).toEqual({ text: 'a {"value": 1' });
});

test("recovery work is bounded on adversarial lines", () => {
  const line = '{"value":1}'.repeat(50_000);
  const started = Date.now();
  expect(splitLine(line)).toEqual({ text: line });
  expect(Date.now() - started).toBeLessThan(1000);
});

test("ScriptText keeps lines and partial text exactly as written", () => {
  const text = new ScriptText();
  expect(text.take()).toBeUndefined();
  text.addLine("a");
  text.addLine("");
  text.addLine("λ");
  expect(text.bytes).toBe(2 + 1 + 3);
  expect(text.take()).toBe("a\n\nλ");
  expect(text.bytes).toBe(0);
  expect(text.take()).toBeUndefined();

  // Partial text continues on the same line as what follows it.
  text.addPartial("loading... ");
  text.addPartial("");
  text.addPartial("done");
  text.addLine("!");
  text.addPartial("tail");
  expect(text.take()).toBe("loading... done!\ntail");

  // Only the final newline is dropped (the entry separator restores it); blank lines are kept.
  text.addLine("x");
  text.addLine("");
  expect(text.take()).toBe("x\n");
  text.addLine("");
  expect(text.take()).toBe("");
});
