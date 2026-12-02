"use strict";

/** Tiny argument helpers for AMS V2 scripts: --name value, --flag. */
const argv = process.argv.slice(2);

function arg(name, fallback = undefined) {
    const index = argv.indexOf(`--${name}`);
    if (index < 0) return fallback;
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`--${name} needs a value`);
    return value;
}

const flag = (name) => argv.includes(`--${name}`);
const command = () => (argv[0] && !argv[0].startsWith("--") ? argv[0] : null);

/**
 * Run a script's main(). With { exit: true } the process exits when main finishes, for scripts
 * that load app helpers holding open connections (Redis).
 */
function run(main, { exit = false } = {}) {
    main()
        .catch((error) => {
            console.error(`ERROR  ${error?.message || error}`);
            process.exitCode = 1;
        })
        .finally(() => {
            if (exit) setTimeout(() => process.exit(process.exitCode || 0), 100);
        });
}

module.exports = { arg, flag, command, run };
