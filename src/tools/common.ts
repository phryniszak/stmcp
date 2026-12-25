/** Argument schemas and annotations shared by the tools. */
import { z } from "zod";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";

/** Only letters and digits: the serial becomes part of STM32_Programmer_CLI's connect options. */
export const serialSchema = z.string().regex(/^[0-9A-Za-z]+$/, "an ST-LINK serial has only letters and digits");
export const frequencySchema = z.number().int().positive();

/** Changes nothing on the target. */
export const READ_ONLY: ToolAnnotations = { readOnlyHint: true, openWorldHint: false };
/** Changes only the debug session. */
export const SESSION_ONLY: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
/** Can stop, restart or change the firmware, and with it whatever the board controls. */
export const AFFECTS_TARGET: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };
