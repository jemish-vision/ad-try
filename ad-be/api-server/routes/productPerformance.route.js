const express = require("express");
const router = express.Router();

const { verifyToken } = require("../middleware/user.auth");
const { getProductPerformanceTrend, syncVendorSales } = require("../controllers/productPerformance.controller");

router.post(
  "/get-product-trend",
  verifyToken,
  getProductPerformanceTrend
);

router.post(
  "/sync-vendor-sales",
  verifyToken,
  syncVendorSales
);

module.exports = router;
