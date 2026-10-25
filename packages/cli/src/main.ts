#!/usr/bin/env bun
import "./wire.ts";
import { main } from "./commands.ts";

process.exitCode = await main(process.argv.slice(2));
