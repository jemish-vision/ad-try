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

function run(main) {
    main().catch((error) => {
        console.error(`ERROR  ${error?.message || error}`);
        process.exitCode = 1;
    });
}

module.exports = { arg, flag, command, run };
