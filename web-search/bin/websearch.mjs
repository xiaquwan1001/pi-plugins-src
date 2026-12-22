#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
/**
 * Thin pi-web-search-local CLI entry: delegates to the generic `web-search-core` CLI.
 * Keeps the `websearch` bin name / exit-code contract for existing installs.
 */
import "web-search-core/cli";
