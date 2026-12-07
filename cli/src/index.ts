#!/usr/bin/env bun
/**
 * zxrpc. In a terminal with no arguments: the live dashboard. Anything else
 * (subcommands, --help, --json, pipes, agents, --mcp) goes to incur.
 */

import cli from './cli'

const args = process.argv.slice(2)
const terminal = process.stdin.isTTY && process.stdout.isTTY

if (args.length === 0 && terminal) {
  await cli.serve(['watch'])
} else {
  await cli.serve()
}
