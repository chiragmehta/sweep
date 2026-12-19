#!/usr/bin/env node

import process from "node:process";

const MENU = ["Sweep Demo Menu", "1: Status", "2: Info", "q: Quit"].join("\n");

let exiting = false;
let lineBuffer = "";

function writeLine(text = "") {
  process.stdout.write(`${text}\n`);
}

function prompt() {
  process.stdout.write("> ");
}

function quit() {
  if (exiting) return;
  exiting = true;
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(false);
  }
  process.stdin.pause();
  writeLine("Goodbye.");
  process.exit(0);
}

/** @param {string} rawChoice */
function handleChoice(rawChoice) {
  const choice = rawChoice.trim().toLowerCase();
  if (!choice) return;

  if (choice === "1") {
    const uptimeSec = Math.floor(process.uptime());
    writeLine(`Status: OK (uptime ${uptimeSec}s, node ${process.version})`);
    prompt();
    return;
  }

  if (choice === "2") {
    writeLine(`Info: Sweep terminal example (${process.platform}/${process.arch})`);
    prompt();
    return;
  }

  if (choice === "q") {
    quit();
    return;
  }

  writeLine(`Unknown option: ${rawChoice}. Choose 1, 2, or q.`);
  prompt();
}

/** @param {string} chunk */
function onTtyData(chunk) {
  for (const ch of chunk) {
    if (ch === "\x03" || ch === "\x04") {
      writeLine();
      quit();
      return;
    }
    if (ch === "\r" || ch === "\n") {
      continue;
    }
    if (ch === "\x1b") {
      return;
    }
    writeLine(ch);
    handleChoice(ch);
    if (exiting) return;
  }
}

/** @param {string} chunk */
function onPipeData(chunk) {
  lineBuffer += chunk;
  const parts = lineBuffer.split(/\r?\n/);
  lineBuffer = parts.pop() ?? "";
  for (const line of parts) {
    handleChoice(line);
    if (exiting) return;
  }
}

writeLine(MENU);
prompt();

process.stdin.setEncoding("utf8");
if (process.stdin.isTTY) {
  process.stdin.setRawMode(true);
  process.stdin.on("data", onTtyData);
} else {
  process.stdin.on("data", onPipeData);
  process.stdin.on("end", () => {
    if (lineBuffer.trim()) {
      handleChoice(lineBuffer);
    }
    quit();
  });
}
process.stdin.resume();
