const { Op } = require("sequelize");
const sequelizeSource = require("../../config/sourceDb");
const {
  Checkout,
  User,
  PickAndCollect,
  Product,
  GiftReceiverDetail,
} = require("../../models");
const {
  sendToUser,
} = require("../../services/notifications/notificationService");
const {
  NOTIFICATION_TYPES,
} = require("../../services/notifications/notificationTypes");
const {
  deductStock,
  addStock,
} = require("../../services/products/stockService");
const {
  sendOrderConfirmationEmail,
  sendOrderShippedEmail,
  sendOrderCanceledEmail,
} = require("../../services/notifications/emailService");
const {
  syncCustomerPoints,
} = require("../../services/orders/customerPointsService");
const {
  cancelCodOrder,
} = require("../../services/orders/codManagementService");

const PAYMENT_TYPE_LABELS = {
  1: "COD",
  2: "PayHere",
  3: "Mintpay",
  4: "Koko",
};

function resolvePaymentTypeLabel(type) {
  if (type === null || type === undefined) return "Unknown";
  const num = Number(type);
  return PAYMENT_TYPE_LABELS[num] || String(type);
}


exports.getAllOrders = async (req, res, next) => {
  try {
    const {
      status,
      device,
      order_type,
      start_date,
      end_date,
      location,
      location_name,
    } = req.query;

    const userInclude = {
      model: User,
      attributes: ["id", "fname", "lname", "email", "phone", "platform"],
    };

    if (device) {
      userInclude.where = { platform: device };
      userInclude.required = true;
    }

    let checkouts = [];
    let pickAndCollects = [];

    // Common date filter
    const dateFilter = {};

    if (start_date && end_date) {
      dateFilter.created_at = {
        [Op.between]: [
          new Date(`${start_date} 00:00:00`),
          new Date(`${end_date} 23:59:59`),
        ],
      };
    } else if (start_date) {
      dateFilter.created_at = {
        [Op.gte]: new Date(`${start_date} 00:00:00`),
      };
    } else if (end_date) {
      dateFilter.created_at = {
        [Op.lte]: new Date(`${end_date} 23:59:59`),
      };
    }

    // Fetch Delivery Orders (Checkouts)
    if (!order_type || order_type === "delivery") {
      const checkoutWhere = {
        payment_status: "success",
        ...dateFilter,
      };
      if (status) checkoutWhere.status = status;

      checkouts = await Checkout.findAll({
        where: checkoutWhere,
        include: [
          userInclude,
          { model: GiftReceiverDetail, as: "giftDetails" },
        ],
        order: [["id", "DESC"]],
      });
    }

    // Fetch Pick & Collect Orders
    if (!order_type || order_type === "pick_and_collect") {
      const pcWhere = {
        payment_status: "success",
        ...dateFilter,
      };
      if (status) pcWhere.status = status;

      // Filter Pick & Collect by location / location_name (Checkout/delivery data is not filtered by location)
      if (location || location_name) {
        const orConditions = [];
        if (location) {
          orConditions.push({ location: location });
          orConditions.push({ location_name: { [Op.like]: `%${location}%` } });
        }
        if (location_name) {
          orConditions.push({
            location_name: { [Op.like]: `%${location_name}%` },
          });
        }
        pcWhere[Op.or] = orConditions;
      }

      pickAndCollects = await PickAndCollect.findAll({
        where: pcWhere,
        include: [
          userInclude,
          {
            model: Product,
            as: "product",
            attributes: ["prod_name", "selling_price", "prod_code"],
          },
        ],
        order: [["id", "DESC"]],
      });
    }

    // Format Checkouts
    const formattedCheckouts = checkouts.map((order) => {
      const json = order.toJSON ? order.toJSON() : order;
      const result = {
        record_type: "delivery",
        notification_type: NOTIFICATION_TYPES.ORDER_PLACED,
        ...json,
      };

      if (json.user) {
        result.customer_name =
          `${json.user.fname || ""} ${json.user.lname || ""}`.trim();

        let platformVal = json.user.platform;
        if (device) platformVal = device;

        result.device = Number(platformVal) || null;
        if (result.device === 1) result.source = "Android";
        else if (result.device === 2) result.source = "Ios";
        else if (result.device === 3) result.source = "Web";
        else result.source = "Unknown";
      } else {
        result.customer_name = "N/A";
        result.source = "Unknown";
      }

      let payload = result.payload;
      if (typeof payload === "string") {
        try {
          payload = JSON.parse(payload);
        } catch (e) {
          payload = {};
        }
      }

      const totals = payload?.totals || {};
      const orderType = Number(result.type);
      const isBnpl = orderType === 3 || orderType === 4;

      if (isBnpl) {
        totals.codCharge = 0;
        totals.productDiscountTotal = 0;
        totals.discountAmount = 0;
        totals.appliedCoupon = null;

        let originalSub = Number(totals.originalSubTotal || 0);
        if (!originalSub && Array.isArray(payload?.items) && payload.items.length > 0) {
          originalSub = payload.items.reduce((sum, it) => {
            const p = it.product || {};
            const orig = Number(p.original_price || p.selling_price || 0);
            return sum + orig * Number(it.quantity || 1);
          }, 0);
        }
        if (!originalSub && totals.subTotal) {
          originalSub = Number(totals.subTotal) + Number(totals.productDiscountTotal || 0);
        }
        if (!originalSub) {
          originalSub = Number(totals.subTotal || 0);
        }

        const courier = Number(totals.courierCharge || 0);
        totals.subTotal = originalSub;
        totals.originalSubTotal = originalSub;
        totals.courierCharge = courier;
        totals.netTotalWithoutCod = originalSub + courier;
        totals.netTotalWithCod = totals.netTotalWithoutCod;
        result.amount = totals.netTotalWithoutCod;
        if (Array.isArray(payload?.items)) {
          payload.items = payload.items.map((item) => ({
            ...item,
            product: {
              ...item.product,
              selling_price: item.product?.original_price || item.product?.selling_price,
            },
          }));
        }
      } else if (orderType === 1) {
        result.amount = totals.netTotalWithCod || totals.subTotal || 0;
      } else {
        totals.codCharge = 0;
        result.amount = totals.netTotalWithoutCod || totals.subTotal || 0;
        if (totals.netTotalWithoutCod !== undefined) {
          totals.netTotalWithCod = totals.netTotalWithoutCod;
        }
      }
      result.totals = totals;
      result.raw_payload = payload;
      result.payment_type_label = resolvePaymentTypeLabel(result.type);
      result.payment_type_name = result.payment_type_label;

      return result;
    });

    // Format Pick & Collects
    const formattedPCs = pickAndCollects.map((pc) => {
      const json = pc.toJSON ? pc.toJSON() : pc;
      const productData = json.product || {
        prod_name: "Unknown",
        selling_price: 0,
        prod_code: json.prod_code,
      };

      const result = {
        record_type: "pick_and_collect",
        notification_type: NOTIFICATION_TYPES.ORDER_PLACED,
        order_id: json.pick_and_collect_id,
        ...json,
      };

      if (json.user) {
        result.customer_name =
          `${json.user.fname || ""} ${json.user.lname || ""}`.trim();

        let platformVal = json.user.platform;
        if (device) platformVal = device;

        result.device = Number(platformVal) || null;
        if (result.device === 1) result.source = "Android";
        else if (result.device === 2) result.source = "Ios";
        else if (result.device === 3) result.source = "Web";
        else result.source = "Unknown";
      } else {
        result.customer_name = "N/A";
        result.source = "Unknown";
      }

      // Add complete summary for the list
      result.total_items = 1;
      const orderType = Number(json.type);
      const isBnpl = orderType === 3 || orderType === 4;
      const originalPrice = parseFloat(productData.selling_price) || 0;
      const pickedQty = parseFloat(json.picked_qty) || 1;
      const originalSubTotal = originalPrice * pickedQty;

      let discountAmount = isBnpl ? 0 : (parseFloat(json.discount_amount) || 0);
      let netTotal = parseFloat(json.net_amount);
      if (isBnpl) {
        netTotal = originalSubTotal;
      } else if (isNaN(netTotal)) {
        netTotal = originalSubTotal - discountAmount;
      }

      const subTotal = isBnpl ? originalSubTotal : (netTotal + discountAmount);
      const productDiscountTotal = isBnpl
        ? 0
        : (originalSubTotal > subTotal ? originalSubTotal - subTotal : 0);

      result.amount = netTotal;
      result.totals = {
        originalSubTotal,
        productDiscountTotal,
        subTotal,
        discountAmount,
        netTotalWithCod: netTotal,
        netTotalWithoutCod: netTotal,
        codCharge: 0,
        courierCharge: 0,
      };

      result.payment_type_label = resolvePaymentTypeLabel(result.type);
      result.payment_type_name = result.payment_type_label;

      return result;
    });

    // Combine and Sort
    const combined = [...formattedCheckouts, ...formattedPCs].sort((a, b) => {
      const dateA = new Date(a.created_at || 0);
      const dateB = new Date(b.created_at || 0);
      return dateB - dateA;
    });

    const finalResults = [];
    const seen = new Set();
    for (const item of combined) {
      const key = `${item.record_type}_${item.id}`;
      if (!seen.has(key)) {
        seen.add(key);
        finalResults.push(item);
      }
    }

    res.json(finalResults);
  } catch (e) {
    next(e);
  }
};

exports.getOrderById = async (req, res, next) => {
  try {
    const { order_id: rawOrderId } = req.params;
    const orderIdValue = isNaN(Number(rawOrderId))
      ? rawOrderId
      : Number(rawOrderId);

    // 1. Try Checkout table
    let checkout = await Checkout.findOne({
      where: { order_id: orderIdValue },
      include: [
        {
          model: User,
          attributes: [
            "id",
            "fname",
            "lname",
            "email",
            "phone",
            "country",
            "address",
            "city",
            "province",
            "postal_code",
            "platform",
          ],
        },
        {
          model: GiftReceiverDetail,
          as: "giftDetails",
        },
      ],
    });

    if (checkout) {
      const json = checkout.toJSON ? checkout.toJSON() : checkout;
      let payload = json.payload;
      if (typeof payload === "string") {
        try {
          payload = JSON.parse(payload);
        } catch (e) {}
      }

      let source = "Unknown";
      let device = null;
      if (json.user && json.user.platform) {
        device = Number(json.user.platform);
        if (device === 1) source = "Android";
        else if (device === 2) source = "Ios";
        else if (device === 3) source = "Web";
      }

      if (json.user) {
        json.customer_name =
          `${json.user.fname || ""} ${json.user.lname || ""}`.trim();
      }

      const totals = payload?.totals || {};
      const orderType = Number(json.type);
      const isBnpl = orderType === 3 || orderType === 4;

      if (isBnpl) {
        totals.codCharge = 0;
        totals.productDiscountTotal = 0;
        totals.discountAmount = 0;
        totals.appliedCoupon = null;

        let originalSub = Number(totals.originalSubTotal || 0);
        if (!originalSub && Array.isArray(payload?.items) && payload.items.length > 0) {
          originalSub = payload.items.reduce((sum, it) => {
            const p = it.product || {};
            const orig = Number(p.original_price || p.selling_price || 0);
            return sum + orig * Number(it.quantity || 1);
          }, 0);
        }
        if (!originalSub && totals.subTotal) {
          originalSub = Number(totals.subTotal) + Number(totals.productDiscountTotal || 0);
        }
        if (!originalSub) {
          originalSub = Number(totals.subTotal || 0);
        }

        const courier = Number(totals.courierCharge || 0);
        totals.subTotal = originalSub;
        totals.originalSubTotal = originalSub;
        totals.courierCharge = courier;
        totals.netTotalWithoutCod = originalSub + courier;
        totals.netTotalWithCod = totals.netTotalWithoutCod;
        if (Array.isArray(payload?.items)) {
          payload.items = payload.items.map((item) => ({
            ...item,
            product: {
              ...item.product,
              selling_price: item.product?.original_price || item.product?.selling_price,
            },
          }));
        }
      } else if (orderType === 1) {
        // COD - Ensure codCharge is present (though it should be in payload already)
        // No changes needed if payload was saved correctly, but ensuring it's treated as COD
      } else {
        // Card (2) - Force codCharge to 0
        totals.codCharge = 0;
        if (totals.netTotalWithoutCod !== undefined) {
          totals.netTotalWithCod = totals.netTotalWithoutCod;
        }
      }

      return res.json({
        record_type: "checkout",
        id: json.id,
        order_id: json.order_id,
        user_id: json.user_id,
        customer_name: json.customer_name || "N/A",
        user: json.user || null,
        device,
        source,
        type: json.type,
        type_name: json.type_name,
        payment_type_label: resolvePaymentTypeLabel(json.type),
        payment_type_name: resolvePaymentTypeLabel(json.type),
        status: json.status,
        payment_status: json.payment_status,
        created_at: json.created_at,
        updated_at: json.updated_at,
        payload_items: payload?.items || [],
        totals: totals,
        giftDetails: json.giftDetails || null,
        raw_payload: payload,
      });
    }

    // 2. Try PickAndCollect table
    const { PickAndCollect, Product } = require("../../models");
    let pickAndCollect = await PickAndCollect.findOne({
      where: { pick_and_collect_id: orderIdValue },
      include: [
        {
          model: User,
          attributes: ["id", "fname", "lname", "email", "phone", "platform"],
        },
        {
          model: Product,
          as: "product",
          attributes: ["prod_name", "selling_price", "prod_code"],
        },
      ],
    });

    if (pickAndCollect) {
      const pc = pickAndCollect.toJSON
        ? pickAndCollect.toJSON()
        : pickAndCollect;
      let source = "Unknown";
      let device = null;

      if (pc.user && pc.user.platform) {
        device = Number(pc.user.platform);
        if (device === 1) source = "Android";
        else if (device === 2) source = "Ios";
        else if (device === 3) source = "Web";
      }

      if (pc.user) {
        pc.customer_name =
          `${pc.user.fname || ""} ${pc.user.lname || ""}`.trim();
      }

      // Reconstruct single item payload for Pick & Collect
      const productData = pc.product || {
        prod_name: "Unknown",
        selling_price: 0,
        prod_code: pc.prod_code,
      };

      const payload_items = [
        {
          product: productData,
          quantity: pc.picked_qty,
        },
      ];

      const orderType = Number(pc.type);
      const isBnpl = orderType === 3 || orderType === 4;
      const originalPrice = parseFloat(productData.selling_price) || 0;
      const pickedQty = parseFloat(pc.picked_qty) || 1;
      const originalSubTotal = originalPrice * pickedQty;

      let discountAmount = isBnpl ? 0 : (parseFloat(pc.discount_amount) || 0);
      let netTotal = parseFloat(pc.net_amount);
      if (isBnpl) {
        netTotal = originalSubTotal;
      } else if (isNaN(netTotal)) {
        netTotal = originalSubTotal - discountAmount;
      }

      const subTotal = isBnpl ? originalSubTotal : (netTotal + discountAmount);
      const productDiscountTotal = isBnpl
        ? 0
        : (originalSubTotal > subTotal ? originalSubTotal - subTotal : 0);

      const itemsForResponse = [
        {
          product: {
            ...productData,
            selling_price: originalPrice,
          },
          quantity: pc.picked_qty,
        },
      ];

      return res.json({
        record_type: "pick_and_collect",
        id: pc.id,
        order_id: pc.pick_and_collect_id,
        user_id: pc.user_id,
        customer_name: pc.customer_name || "N/A",
        user: pc.user || null,
        device,
        source,
        type: pc.type,
        type_name: pc.type_name || "pick & collect",
        payment_type_label: resolvePaymentTypeLabel(pc.type),
        payment_type_name: resolvePaymentTypeLabel(pc.type),
        location: pc.location,
        location_name: pc.location_name,
        status: pc.status,
        payment_status: pc.payment_status,
        created_at: pc.created_at,
        updated_at: pc.updated_at,
        payload_items: itemsForResponse,
        totals: {
          originalSubTotal: originalSubTotal,
          productDiscountTotal: productDiscountTotal,
          subTotal: subTotal,
          discountAmount: discountAmount,
          netTotalWithCod: netTotal,
          netTotalWithoutCod: netTotal,
          codCharge: 0,
          courierCharge: 0,
        },
      });
    }

    return res.status(404).json({ message: "Order not found" });
  } catch (e) {
    next(e);
  }
};

exports.updateOrderStatus = async (req, res, next) => {
  try {
    const { order_id: rawOrderId } = req.params;
    const { status, location: overrideLocation } = req.body || {};

    if (!status) {
      return res.status(400).json({ message: "status is required" });
    }

    const orderIdValue = isNaN(Number(rawOrderId))
      ? rawOrderId
      : Number(rawOrderId);

    let crmPointsResult = null;
    let crmPointsError = null;

    // 1. Try Checkout table
    let checkout = await Checkout.findOne({
      where: { order_id: orderIdValue },
      include: [{ model: User }],
    });
    if (checkout) {
      const oldStatus = checkout.status;

      // Idempotency guard: don't re-deduct stock if already confirmed
      if (
        status.toLowerCase() === "confirmed" &&
        oldStatus.toLowerCase() === "confirmed"
      ) {
        return res.status(409).json({
          message: "Order is already confirmed. Stock deduction skipped.",
        });
      }

      // Parse rowConfigs from the location field (sent as JSON string from the frontend)
      let rowConfigs = null;
      if (overrideLocation) {
        try {
          const parsed = JSON.parse(overrideLocation);
          if (Array.isArray(parsed)) rowConfigs = parsed;
        } catch (_) {
          // Not JSON – treat as a plain location string (legacy behaviour)
        }
      }

      // --- Validate rowConfigs before persisting ---
      if (status.toLowerCase() === "confirmed" && rowConfigs) {
        // Every row must have a location and a positive quantity
        const invalid = rowConfigs.filter(
          (r) => !r.location || !r.prod_code || !(r.quantity > 0),
        );
        if (invalid.length > 0) {
          return res.status(400).json({
            message:
              "All confirmation rows must have a location, product code, and positive quantity.",
            invalid_rows: invalid,
          });
        }

        // Detect duplicate (prod_code + location + price_level_id) combos
        const seen = new Set();
        for (const r of rowConfigs) {
          const key = `${r.prod_code}__${r.location}__${r.price_level_id || ""}`;
          if (seen.has(key)) {
            return res.status(400).json({
              message: `Duplicate row detected for product ${r.prod_code} at location ${r.location} with the same price level. Please merge or remove the duplicate.`,
            });
          }
          seen.add(key);
        }
      }

      // Build payload update
      let currentPayload = checkout.payload || {};
      if (typeof currentPayload === "string") {
        try {
          currentPayload = JSON.parse(currentPayload);
        } catch (_) {}
      }

      const updateData = { status, updated_at: new Date() };
      if (rowConfigs) {
        // Store confirmed rowConfigs in payload for audit trail
        updateData.payload = { ...currentPayload, confirmed_rows: rowConfigs };
      } else if (overrideLocation) {
        // Legacy single-location override
        updateData.payload = { ...currentPayload, location: overrideLocation };
      }

      await checkout.update(updateData);

      // Deduct stock only when transitioning TO confirmed
      const isBeingConfirmed =
        status.toLowerCase() === "confirmed" &&
        oldStatus.toLowerCase() !== "confirmed";

      console.log(
        `[OrderUpdate] Checkout ${orderIdValue} status: ${oldStatus} -> ${status}`,
      );

      if (isBeingConfirmed) {
        const payload = checkout.payload || {};
        let device = null;
        if (checkout.user && checkout.user.platform) {
          device = Number(checkout.user.platform);
        } else if (payload.device) {
          device = Number(payload.device);
        }
        const iid = device === 3 ? "WEB" : "APP";

        if (rowConfigs && rowConfigs.length > 0) {
          // New multi-location/price-level deduction flow
          console.log(
            `[OrderUpdate] Triggering rowConfigs stock deduction for ${rowConfigs.length} rows`,
          );
          for (const row of rowConfigs) {
            const {
              prod_code: prodCode,
              location,
              quantity,
              selling_price: rowPrice,
            } = row;
            if (!prodCode || prodCode === "N/A" || !location || !(quantity > 0))
              continue;
            console.log(
              `[OrderUpdate] Deducting ${quantity} of ${prodCode} @ ${location} (price: ${rowPrice ?? "auto"})`,
            );
            await deductStock(
              prodCode,
              location,
              quantity,
              iid,
              rowPrice ?? null,
            ).catch((err) =>
              console.error(
                `[OrderUpdate] Stock deduction failed for ${prodCode}:`,
                err,
              ),
            );
          }
        } else {
          // Legacy single-location flow
          const items = payload.items || [];
          const location = overrideLocation || payload.location || "001";
          console.log(
            `[OrderUpdate] Triggering legacy stock deduction for ${items.length} items at location ${location}`,
          );
          for (const item of items) {
            const prodCode = item.product?.prod_code || item.prod_code;
            if (prodCode && prodCode !== "N/A") {
              console.log(
                `[OrderUpdate] Deducting ${item.quantity} units of ${prodCode}`,
              );
              await deductStock(prodCode, location, item.quantity, iid).catch(
                (err) =>
                  console.error(
                    `[OrderUpdate] Stock deduction failed for ${prodCode}:`,
                    err,
                  ),
              );
            }
          }
        }
      }

      // Restore stock only when transitioning to canceled from confirmed/shipped
      const isBeingCanceled =
        status.toLowerCase() === "canceled" &&
        oldStatus.toLowerCase() !== "canceled" &&
        ["confirmed"].includes(oldStatus.toLowerCase());

      // Sync CRM customer points when transitioning TO delivery
      const isBeingDelivered =
        status.toLowerCase() === "delivery" &&
        oldStatus.toLowerCase() !== "delivery";

      if (isBeingDelivered) {
        // Call CRM customer-points/update on delivery (Checkout)
        try {
          crmPointsResult = await syncCustomerPoints({
            order: checkout,
            user: checkout.user,
            orderId: checkout.order_id,
            action: "update",
          });
          console.log(
            `[OrderUpdate] CRM points update for Checkout ${checkout.order_id}:`,
            JSON.stringify(crmPointsResult),
          );
        } catch (err) {
          console.error(
            `[OrderUpdate] CRM points update failed for Checkout ${checkout.order_id}:`,
            err.message,
          );
          crmPointsError = err.message;
        }
      }

      if (isBeingCanceled) {
        let savedPayload = checkout.payload || {};
        if (typeof savedPayload === "string") {
          try {
            savedPayload = JSON.parse(savedPayload);
          } catch (_) {}
        }

        let device = null;
        if (checkout.user && checkout.user.platform) {
          device = Number(checkout.user.platform);
        } else if (savedPayload.device) {
          device = Number(savedPayload.device);
        }
        const iid = device === 3 ? "WEB" : "APP";

        const savedRowConfigs = savedPayload.confirmed_rows;

        if (savedRowConfigs && savedRowConfigs.length > 0) {
          console.log(
            `[OrderUpdate] Triggering rowConfigs stock restoration for ${savedRowConfigs.length} rows (Checkout)`,
          );
          for (const row of savedRowConfigs) {
            const {
              prod_code: prodCode,
              location,
              quantity,
              selling_price: rowPrice,
            } = row;
            if (!prodCode || prodCode === "N/A" || !location || !(quantity > 0))
              continue;
            console.log(
              `[OrderUpdate] Restoring ${quantity} of ${prodCode} @ ${location} (price: ${rowPrice ?? "auto"})`,
            );
            await addStock(
              prodCode,
              location,
              quantity,
              iid,
              rowPrice ?? null,
            ).catch((err) =>
              console.error(
                `[OrderUpdate] Stock restoration failed for ${prodCode}:`,
                err,
              ),
            );
          }
        } else {
          // Legacy single-location flow
          const items = savedPayload.items || [];
          const location = savedPayload.location || "001";
          console.log(
            `[OrderUpdate] Triggering legacy stock restoration for ${items.length} items at location ${location} (Checkout)`,
          );
          for (const item of items) {
            const prodCode = item.product?.prod_code || item.prod_code;
            if (prodCode && prodCode !== "N/A") {
              console.log(
                `[OrderUpdate] Restoring ${item.quantity} units of ${prodCode}`,
              );
              await addStock(prodCode, location, item.quantity, iid).catch(
                (err) =>
                  console.error(
                    `[OrderUpdate] Stock restoration failed for ${prodCode}:`,
                    err,
                  ),
              );
            }
          }
        }
      }

      if (
        status.toLowerCase() === "canceled" &&
        oldStatus.toLowerCase() !== "canceled" &&
        Number(checkout.type) === 1
      ) {
        await cancelCodOrder({ orderId: checkout.order_id });
      }

      // Restore stock when transitioning TO returned from confirmed (COD only)

      const isBeingReturned =
        status.toLowerCase() === "returned" &&
        oldStatus.toLowerCase() !== "returned" &&
        Number(checkout.type) === 1 &&
        ["confirmed"].includes(oldStatus.toLowerCase());

      if (isBeingReturned) {
        let savedPayload = checkout.payload || {};
        if (typeof savedPayload === "string") {
          try {
            savedPayload = JSON.parse(savedPayload);
          } catch (_) {}
        }

        let device = null;
        if (checkout.user && checkout.user.platform) {
          device = Number(checkout.user.platform);
        } else if (savedPayload.device) {
          device = Number(savedPayload.device);
        }
        const iid = device === 3 ? "WEB" : "APP";

        const savedRowConfigs = savedPayload.confirmed_rows;

        if (savedRowConfigs && savedRowConfigs.length > 0) {
          console.log(
            `[OrderUpdate] Triggering rowConfigs stock return for ${savedRowConfigs.length} rows (Checkout)`,
          );
          for (const row of savedRowConfigs) {
            const {
              prod_code: prodCode,
              location,
              quantity,
              selling_price: rowPrice,
            } = row;
            if (!prodCode || prodCode === "N/A" || !location || !(quantity > 0))
              continue;
            console.log(
              `[OrderUpdate] Returning ${quantity} of ${prodCode} @ ${location} (price: ${rowPrice ?? "auto"})`,
            );
            await addStock(
              prodCode,
              location,
              quantity,
              iid,
              rowPrice ?? null,
              "RETURN",
            ).catch((err) =>
              console.error(
                `[OrderUpdate] Stock return failed for ${prodCode}:`,
                err,
              ),
            );
          }
        } else {
          // Legacy single-location flow
          const items = savedPayload.items || [];
          const location = savedPayload.location || "001";
          console.log(
            `[OrderUpdate] Triggering legacy stock return for ${items.length} items at location ${location} (Checkout)`,
          );
          for (const item of items) {
            const prodCode = item.product?.prod_code || item.prod_code;
            if (prodCode && prodCode !== "N/A") {
              console.log(
                `[OrderUpdate] Returning ${item.quantity} units of ${prodCode}`,
              );
              await addStock(
                prodCode,
                location,
                item.quantity,
                iid,
                null,
                "RETURN",
              ).catch((err) =>
                console.error(
                  `[OrderUpdate] Stock return failed for ${prodCode}:`,
                  err,
                ),
              );
            }
          }
        }
      }

      // Update cod_management & payment_summaries when shipping with an order_no
      if (
        status.toLowerCase() === "shipped" &&
        oldStatus.toLowerCase() !== "shipped"
      ) {
        const { order_no } = req.body || {};
        if (order_no) {
          const orderIdStr = String(checkout.order_id);
          try {
            await sequelizeSource.query(
              `UPDATE cod_management SET doc_no = :orderNo, updated_at = NOW()
               WHERE (doc_no = :orderId OR receipt_no = :orderId)`,
              {
                replacements: {
                  orderNo: String(order_no),
                  orderId: orderIdStr,
                },
                type: sequelizeSource.QueryTypes.UPDATE,
              },
            );
            console.log(
              `[OrderUpdate] Updated cod_management for Checkout ${checkout.order_id} with order_no ${order_no}`,
            );
          } catch (err) {
            console.error(
              `[OrderUpdate] Failed to update cod_management for Checkout ${checkout.order_id}:`,
              err,
            );
          }
          try {
            await sequelizeSource.query(
              `UPDATE payment_summaries SET ref_doc_no = :orderNo, updated_at = NOW()
               WHERE (doc_no = :orderId OR ref_doc_no = :orderId)`,
              {
                replacements: {
                  orderNo: String(order_no),
                  orderId: orderIdStr,
                },
                type: sequelizeSource.QueryTypes.UPDATE,
              },
            );
            console.log(
              `[OrderUpdate] Updated payment_summaries for Checkout ${checkout.order_id} with order_no ${order_no}`,
            );
          } catch (err) {
            console.error(
              `[OrderUpdate] Failed to update payment_summaries for Checkout ${checkout.order_id}:`,
              err,
            );
          }
        }
      }

      await sendToUser(checkout.user_id, {
        title: "Order status updated",
        body: `Your order ${checkout.order_id} status is now ${status}.`,
        data: {
          notification_type: NOTIFICATION_TYPES.ORDER_STATUS_UPDATE,
          order_id: String(checkout.order_id),
          status,
        },
      });

      if (checkout.user) {
        try {
          // If payload is a string, it was parsed above into `currentPayload`
          const cartItems = currentPayload?.items || [];
          const userObj = checkout.user?.toJSON
            ? checkout.user.toJSON()
            : checkout.user;
          const checkoutObj = checkout.toJSON ? checkout.toJSON() : checkout;

          if (
            status.toLowerCase() === "confirmed" &&
            oldStatus.toLowerCase() !== "confirmed"
          ) {
            await sendOrderConfirmationEmail(userObj, checkoutObj, cartItems);
          } else if (
            status.toLowerCase() === "shipped" &&
            oldStatus.toLowerCase() !== "shipped"
          ) {
            await sendOrderShippedEmail(userObj, checkoutObj, cartItems);
          } else if (
            status.toLowerCase() === "canceled" &&
            oldStatus.toLowerCase() !== "canceled"
          ) {
            await sendOrderCanceledEmail(userObj, checkoutObj, cartItems);
          }
        } catch (emailErr) {
          console.error(
            `[OrderUpdate] Failed to send email for Checkout ${orderIdValue}:`,
            emailErr,
          );
        }
      }

      return res.json({
        message: "Order status updated",
        order_id: checkout.order_id,
        status,
        customer_points: {
          update: {
            attempted: !!crmPointsResult,
            result: crmPointsResult,
            error: crmPointsError,
          },
        },
      });
    }

    // 2. Try PickAndCollect table
    let pickAndCollect = await PickAndCollect.findOne({
      where: { pick_and_collect_id: orderIdValue },
      include: [{ model: User }, { model: Product, as: "product" }],
    });
    if (pickAndCollect) {
      const oldStatus = pickAndCollect.status;

      // Idempotency guard: don't re-deduct stock if already confirmed
      if (
        status.toLowerCase() === "confirmed" &&
        oldStatus.toLowerCase() === "confirmed"
      ) {
        return res.status(409).json({
          message: "Order is already confirmed. Stock deduction skipped.",
        });
      }

      // Parse rowConfigs from the location field (sent as JSON string from the frontend)
      let rowConfigs = null;
      if (overrideLocation) {
        try {
          const parsed = JSON.parse(overrideLocation);
          if (Array.isArray(parsed)) rowConfigs = parsed;
        } catch (_) {
          // Not JSON
        }
      }

      // --- Validate rowConfigs before processing ---
      if (status.toLowerCase() === "confirmed" && rowConfigs) {
        // Every row must have a location and a positive quantity
        const invalid = rowConfigs.filter(
          (r) => !r.location || !r.prod_code || !(r.quantity > 0),
        );
        if (invalid.length > 0) {
          return res.status(400).json({
            message:
              "All confirmation rows must have a location, product code, and positive quantity.",
            invalid_rows: invalid,
          });
        }

        // Detect duplicate (prod_code + location + price_level_id) combos
        const seen = new Set();
        for (const r of rowConfigs) {
          const key = `${r.prod_code}__${r.location}__${r.price_level_id || ""}`;
          if (seen.has(key)) {
            return res.status(400).json({
              message: `Duplicate row detected for product ${r.prod_code} at location ${r.location}.`,
            });
          }
          seen.add(key);
        }

        // Validate total quantity against original order quantity
        const totalConfirmedQty = rowConfigs.reduce(
          (sum, r) => sum + parseFloat(r.quantity),
          0,
        );
        if (totalConfirmedQty > parseFloat(pickAndCollect.picked_qty)) {
          return res.status(400).json({
            message: `Total confirmed quantity (${totalConfirmedQty}) exceeds original order quantity (${pickAndCollect.picked_qty}).`,
          });
        }
      }

      const updateData = { status, updated_at: new Date() };

      // Note: We don't save rowConfigs to PickAndCollect table as there's no payload field
      // and location column is limited in size. We use it primarily for stock deduction.
      if (overrideLocation && !rowConfigs) {
        updateData.location = overrideLocation;
      }

      await pickAndCollect.update(updateData);

      // Deduct stock only when transitioning to confirmed
      const isBeingConfirmed =
        status.toLowerCase() === "confirmed" &&
        oldStatus.toLowerCase() !== "confirmed";

      console.log(
        `[OrderUpdate] PickAndCollect ${orderIdValue} status: ${oldStatus} -> ${status}`,
      );

      if (isBeingConfirmed) {
        let device = null;
        if (pickAndCollect.user && pickAndCollect.user.platform) {
          device = Number(pickAndCollect.user.platform);
        }
        // Fallback if no user device: assume APP if not explicitly WEB
        const iid = device === 3 ? "WEB" : "APP";

        if (rowConfigs && rowConfigs.length > 0) {
          console.log(
            `[OrderUpdate] Triggering rowConfigs stock deduction for ${rowConfigs.length} rows (PickAndCollect)`,
          );
          for (const row of rowConfigs) {
            const {
              prod_code: prodCode,
              location,
              quantity,
              selling_price: rowPrice,
            } = row;
            if (!prodCode || !location || !(quantity > 0)) continue;

            console.log(
              `[OrderUpdate] Deducting ${quantity} of ${prodCode} @ ${location} (price: ${rowPrice ?? "auto"})`,
            );
            await deductStock(
              prodCode,
              location,
              quantity,
              iid,
              rowPrice ?? null,
            ).catch((err) =>
              console.error(
                `[OrderUpdate] Stock deduction failed for ${prodCode}:`,
                err,
              ),
            );
          }
        } else {
          const location = overrideLocation || pickAndCollect.location;
          console.log(
            `[OrderUpdate] Triggering legacy stock deduction for PickAndCollect at location ${location}`,
          );
          await deductStock(
            pickAndCollect.prod_code,
            location,
            pickAndCollect.picked_qty,
            iid,
          ).catch((err) =>
            console.error(
              `[OrderUpdate] Stock deduction failed for ${pickAndCollect.prod_code}:`,
              err,
            ),
          );
        }
      }

      // Sync CRM customer points when transitioning TO delivery
      const isBeingDelivered =
        status.toLowerCase() === "delivery" &&
        oldStatus.toLowerCase() !== "delivery";

      if (isBeingDelivered) {
        // Call CRM customer-points/update on delivery (PickAndCollect)
        try {
          crmPointsResult = await syncCustomerPoints({
            order: pickAndCollect,
            user: pickAndCollect.user,
            orderId: pickAndCollect.pick_and_collect_id,
            action: "update",
          });
          console.log(
            `[OrderUpdate] CRM points update for PickAndCollect ${pickAndCollect.pick_and_collect_id}:`,
            JSON.stringify(crmPointsResult),
          );
        } catch (err) {
          console.error(
            `[OrderUpdate] CRM points update failed for PickAndCollect ${pickAndCollect.pick_and_collect_id}:`,
            err.message,
          );
          crmPointsError = err.message;
        }
      }

      // Restore stock only when transitioning TO canceled from confirmed/shipped
      const isBeingCanceled =
        status.toLowerCase() === "canceled" &&
        oldStatus.toLowerCase() !== "canceled" &&
        ["confirmed"].includes(oldStatus.toLowerCase());

      if (isBeingCanceled) {
        let device = null;
        if (pickAndCollect.user && pickAndCollect.user.platform) {
          device = Number(pickAndCollect.user.platform);
        }
        const iid = device === 3 ? "WEB" : "APP";

        const location = pickAndCollect.location;
        console.log(
          `[OrderUpdate] Triggering stock restoration for PickAndCollect at location ${location} (PickAndCollect)`,
        );
        await addStock(
          pickAndCollect.prod_code,
          location,
          pickAndCollect.picked_qty,
          iid,
        ).catch((err) =>
          console.error(
            `[OrderUpdate] Stock restoration failed for ${pickAndCollect.prod_code}:`,
            err,
          ),
        );
      }

      if (
        status.toLowerCase() === "canceled" &&
        oldStatus.toLowerCase() !== "canceled" &&
        Number(pickAndCollect.type) === 1
      ) {
        await cancelCodOrder({ orderId: pickAndCollect.pick_and_collect_id });
      }

      // Restore stock when transitioning TO returned from confirmed (COD only)



      const isBeingReturned =
        status.toLowerCase() === "returned" &&
        oldStatus.toLowerCase() !== "returned" &&
        Number(pickAndCollect.type) === 1 &&
        ["confirmed"].includes(oldStatus.toLowerCase());

      if (isBeingReturned) {
        let device = null;
        if (pickAndCollect.user && pickAndCollect.user.platform) {
          device = Number(pickAndCollect.user.platform);
        }
        const iid = device === 3 ? "WEB" : "APP";

        const location = pickAndCollect.location;
        console.log(
          `[OrderUpdate] Triggering stock return for PickAndCollect at location ${location} (PickAndCollect)`,
        );
        await addStock(
          pickAndCollect.prod_code,
          location,
          pickAndCollect.picked_qty,
          iid,
          null,
          "RETURN",
        ).catch((err) =>
          console.error(
            `[OrderUpdate] Stock return failed for ${pickAndCollect.prod_code}:`,
            err,
          ),
        );
      }

      // Update cod_management & payment_summaries when shipping with an order_no
      if (
        status.toLowerCase() === "shipped" &&
        oldStatus.toLowerCase() !== "shipped"
      ) {
        const { order_no } = req.body || {};
        if (order_no) {
          const orderIdStr = String(pickAndCollect.pick_and_collect_id);
          try {
            await sequelizeSource.query(
              `UPDATE cod_management SET doc_no = :orderNo, updated_at = NOW()
               WHERE (doc_no = :orderId OR receipt_no = :orderId)`,
              {
                replacements: {
                  orderNo: String(order_no),
                  orderId: orderIdStr,
                },
                type: sequelizeSource.QueryTypes.UPDATE,
              },
            );
            console.log(
              `[OrderUpdate] Updated cod_management for PickAndCollect ${pickAndCollect.pick_and_collect_id} with order_no ${order_no}`,
            );
          } catch (err) {
            console.error(
              `[OrderUpdate] Failed to update cod_management for PickAndCollect ${pickAndCollect.pick_and_collect_id}:`,
              err,
            );
          }
          try {
            await sequelizeSource.query(
              `UPDATE payment_summaries SET ref_doc_no = :orderNo, updated_at = NOW()
               WHERE (doc_no = :orderId OR ref_doc_no = :orderId)`,
              {
                replacements: {
                  orderNo: String(order_no),
                  orderId: orderIdStr,
                },
                type: sequelizeSource.QueryTypes.UPDATE,
              },
            );
            console.log(
              `[OrderUpdate] Updated payment_summaries for PickAndCollect ${pickAndCollect.pick_and_collect_id} with order_no ${order_no}`,
            );
          } catch (err) {
            console.error(
              `[OrderUpdate] Failed to update payment_summaries for PickAndCollect ${pickAndCollect.pick_and_collect_id}:`,
              err,
            );
          }
        }
      }

      await sendToUser(pickAndCollect.user_id, {
        title: "Order status updated",
        body: `Your order ${pickAndCollect.pick_and_collect_id} status is now ${status}.`,
        data: {
          notification_type: NOTIFICATION_TYPES.ORDER_STATUS_UPDATE,
          order_id: String(pickAndCollect.pick_and_collect_id),
          status,
        },
      });

      if (pickAndCollect.user) {
        try {
          // PickAndCollect doesn't use payload/items in the same way, but it has product details
          // We'll mock a cart item for the email service
          const cartItems = [
            {
              product: pickAndCollect.product?.toJSON
                ? pickAndCollect.product.toJSON()
                : pickAndCollect.product,
              quantity: pickAndCollect.picked_qty,
            },
          ];

          const userObj = pickAndCollect.user?.toJSON
            ? pickAndCollect.user.toJSON()
            : pickAndCollect.user;
          const pcObj = pickAndCollect.toJSON
            ? pickAndCollect.toJSON()
            : pickAndCollect;

          if (
            status.toLowerCase() === "confirmed" &&
            oldStatus.toLowerCase() !== "confirmed"
          ) {
            await sendOrderConfirmationEmail(userObj, pcObj, cartItems);
          } else if (
            status.toLowerCase() === "shipped" &&
            oldStatus.toLowerCase() !== "shipped"
          ) {
            await sendOrderShippedEmail(userObj, pcObj, cartItems);
          } else if (
            status.toLowerCase() === "canceled" &&
            oldStatus.toLowerCase() !== "canceled"
          ) {
            await sendOrderCanceledEmail(userObj, pcObj, cartItems);
          }
        } catch (emailErr) {
          console.error(
            `[OrderUpdate] Failed to send email for PickAndCollect ${orderIdValue}:`,
            emailErr,
          );
        }
      }

      return res.json({
        message: "Pick & Collect status updated",
        order_id: pickAndCollect.pick_and_collect_id,
        status,
        customer_points: {
          update: {
            attempted: !!crmPointsResult,
            result: crmPointsResult,
            error: crmPointsError,
          },
        },
      });
    }

    return res.status(404).json({ message: "Order not found" });
  } catch (e) {
    next(e);
  }
};
