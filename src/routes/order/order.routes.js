const router = require("express").Router();
const c = require("../../controllers/order/order.controller");
const pendingOrder = require("../../controllers/order/pendingOrder.controller");

router.get("/all", c.getAllOrders);
router.get("/pending", pendingOrder.getPendingOrders);
router.get("/pending/:order_id", pendingOrder.getPendingOrderById);
router.get("/:order_id", c.getOrderById);
router.put("/:order_id", c.updateOrderStatus);

module.exports = router;
