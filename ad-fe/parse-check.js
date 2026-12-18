const fs = require("fs");
const path = require("path");
const babel = require("@babel/core");

const files = [
  "src/api-wrapper/returns/ApiVendorReturns.js",
  "src/layout/views/returns/vendor/VendorReturns.js",
  "src/layout/views/returns/vendor/VendorReturnsCharts.js",
  "src/layout/views/returns/vendor/VendorReturnsGrid.js",
];

let failed = false;
for (const rel of files) {
  const file = path.join(process.cwd(), rel);
  try {
    babel.transformFileSync(file, {
      presets: [["@babel/preset-react", { runtime: "classic" }]],
      babelrc: false,
      configFile: false,
    });
    console.log("OK   " + rel);
  } catch (err) {
    failed = true;
    console.log("FAIL " + rel);
    console.log(String(err.message));
  }
}
process.exit(failed ? 1 : 0);
