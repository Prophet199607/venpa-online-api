const { Op } = require("sequelize");
const {
  Checkout,
  User,
  PickAndCollect,
  Product,
  GiftReceiverDetail,
} = require("../../models");
const {
  NOTIFICATION_TYPES,
} = require("../../services/notifications/notificationTypes");

const PLATFORM_LABELS = {
  1: "Android",
  2: "Ios",
  3: "Web",
};

const PAYMENT_TYPE_LABELS = {
  1: "COD",
  2: "PayHere",
  3: "Mintpay",
  4: "Koko",
};

/**
 * Resolves human-readable payment method name from numeric payment type.
 */
function resolvePaymentTypeLabel(type) {
  if (type === null || type === undefined) {
    return "Unknown";
  }
  const num = Number(type);
  return PAYMENT_TYPE_LABELS[num] || String(type);
}

const BASE_USER_ATTRIBUTES = ["id", "fname", "lname", "email", "phone", "platform"];
const DETAIL_USER_ATTRIBUTES = [
  ...BASE_USER_ATTRIBUTES,
  "country",
  "address",
  "city",
  "province",
  "postal_code",
];

/**
 * Safely parses a JSON string into an object/value, returning a fallback if parsing fails.
 */
function parseJsonSafe(value, fallback = null) {
  if (value === null || value === undefined || value === "") {
    return fallback;
  }
  if (typeof value !== "string") {
    return value;
  }
  try {
    return JSON.parse(value);
  } catch (e) {
    return fallback;
  }
}

/**
 * Resolves customer display name, normalized device ID, and platform label from a User record.
 */
function resolveCustomerAndDevice(user, deviceOverride = null) {
  if (!user) {
    return {
      customer_name: "N/A",
      device: null,
      source: "Unknown",
    };
  }

  const customer_name = `${user.fname || ""} ${user.lname || ""}`.trim() || "N/A";
  const rawPlatform = deviceOverride || user.platform;
  const device = rawPlatform ? Number(rawPlatform) || null : null;
  const source = PLATFORM_LABELS[device] || "Unknown";

  return { customer_name, device, source };
}

/**
 * Builds a Sequelize created_at date range clause matching existing order filtering.
 */
function buildDateFilter(startDate, endDate) {
  if (startDate && endDate) {
    return {
      created_at: {
        [Op.between]: [
          new Date(`${startDate} 00:00:00`),
          new Date(`${endDate} 23:59:59`),
        ],
      },
    };
  }
  if (startDate) {
    return {
      created_at: {
        [Op.gte]: new Date(`${startDate} 00:00:00`),
      },
    };
  }
  if (endDate) {
    return {
      created_at: {
        [Op.lte]: new Date(`${endDate} 23:59:59`),
      },
    };
  }
  return null;
}

/**
 * Builds a Sequelize clause matching only non-success payment statuses (including NULL).
 * Always excludes "success", even if requested via query parameters.
 */
function buildNonSuccessPaymentClause(paymentStatusParam) {
  if (!paymentStatusParam) {
    return {
      impossible: false,
      clause: {
        [Op.or]: [
          { payment_status: { [Op.ne]: "success" } },
          { payment_status: { [Op.is]: null } },
        ],
      },
    };
  }

  const tokens = String(paymentStatusParam)
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  let includeNull = false;
  const explicitStatuses = [];

  for (const token of tokens) {
    if (token === "success") {
      continue;
    }
    if (token === "null" || token === "unknown") {
      includeNull = true;
    } else if (!explicitStatuses.includes(token)) {
      explicitStatuses.push(token);
    }
  }

  const orConditions = [];
  if (explicitStatuses.length === 1) {
    orConditions.push({ payment_status: explicitStatuses[0] });
  } else if (explicitStatuses.length > 1) {
    orConditions.push({ payment_status: { [Op.in]: explicitStatuses } });
  }
  if (includeNull) {
    orConditions.push({ payment_status: { [Op.is]: null } });
  }

  if (orConditions.length === 0) {
    return { impossible: true, clause: null };
  }

  return {
    impossible: false,
    clause:
      orConditions.length === 1 ? orConditions[0] : { [Op.or]: orConditions },
  };
}

/**
 * Parses numeric payment_type/type filter values into a Sequelize filter clause.
 */
function buildPaymentTypeClause(paymentTypeParam) {
  if (paymentTypeParam === undefined || paymentTypeParam === null || paymentTypeParam === "") {
    return null;
  }

  const values = String(paymentTypeParam)
    .split(",")
    .map((v) => Number(v.trim()))
    .filter((n) => !Number.isNaN(n));

  if (values.length === 0) {
    return null;
  }

  return values.length === 1
    ? { type: values[0] }
    : { type: { [Op.in]: values } };
}

/**
 * Combines common order query conditions under Op.and so multiple Op.or filters never collide.
 */
function buildOrderWhere({
  paymentClause,
  dateFilter,
  status,
  paymentTypeClause,
  location,
  locationName,
  isPickAndCollect = false,
}) {
  const andConditions = [paymentClause];

  if (dateFilter) {
    andConditions.push(dateFilter);
  }
  if (status) {
    andConditions.push({ status });
  }
  if (paymentTypeClause) {
    andConditions.push(paymentTypeClause);
  }

  if (isPickAndCollect && (location || locationName)) {
    const locConditions = [];
    if (location) {
      locConditions.push({ location });
      locConditions.push({ location_name: { [Op.like]: `%${location}%` } });
    }
    if (locationName) {
      locConditions.push({ location_name: { [Op.like]: `%${locationName}%` } });
    }
    andConditions.push({ [Op.or]: locConditions });
  }

  return { [Op.and]: andConditions };
}

/**
 * Normalizes totals and items for a Checkout payload based on payment method (BNPL/COD/Card).
 */
function normalizeCheckoutPayload(rawPayload, typeValue) {
  const payload =
    rawPayload && typeof rawPayload === "object"
      ? {
          ...rawPayload,
          totals: { ...(rawPayload.totals || {}) },
          items: Array.isArray(rawPayload.items) ? rawPayload.items : [],
        }
      : { totals: {}, items: [] };

  const totals = payload.totals;
  const orderType = Number(typeValue);
  const isBnpl = orderType === 3 || orderType === 4;

  let amount = 0;

  if (isBnpl) {
    totals.codCharge = 0;
    totals.productDiscountTotal = 0;
    totals.discountAmount = 0;
    totals.appliedCoupon = null;

    let originalSub = Number(totals.originalSubTotal || 0);
    if (!originalSub && payload.items.length > 0) {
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
    amount = totals.netTotalWithoutCod;

    if (payload.items.length > 0) {
      payload.items = payload.items.map((item) => ({
        ...item,
        product: {
          ...item.product,
          selling_price: item.product?.original_price || item.product?.selling_price,
        },
      }));
    }
  } else if (orderType === 1) {
    amount = totals.netTotalWithCod || totals.subTotal || 0;
  } else {
    totals.codCharge = 0;
    amount = totals.netTotalWithoutCod || totals.subTotal || 0;
    if (totals.netTotalWithoutCod !== undefined) {
      totals.netTotalWithCod = totals.netTotalWithoutCod;
    }
  }

  return { payload, totals, amount };
}

/**
 * Computes totals and item list for a Pick & Collect order based on payment method.
 */
function computePickAndCollectPricing(pcJson, productData) {
  const orderType = Number(pcJson.type);
  const isBnpl = orderType === 3 || orderType === 4;
  const originalPrice = parseFloat(productData.selling_price) || 0;
  const pickedQty = parseFloat(pcJson.picked_qty) || 1;
  const originalSubTotal = originalPrice * pickedQty;

  const discountAmount = isBnpl ? 0 : parseFloat(pcJson.discount_amount) || 0;
  let netTotal = parseFloat(pcJson.net_amount);
  if (isBnpl) {
    netTotal = originalSubTotal;
  } else if (Number.isNaN(netTotal)) {
    netTotal = originalSubTotal - discountAmount;
  }

  const subTotal = isBnpl ? originalSubTotal : netTotal + discountAmount;
  const productDiscountTotal = isBnpl
    ? 0
    : originalSubTotal > subTotal
      ? originalSubTotal - subTotal
      : 0;

  return {
    amount: netTotal,
    totals: {
      originalSubTotal,
      productDiscountTotal,
      subTotal,
      discountAmount,
      netTotalWithCod: netTotal,
      netTotalWithoutCod: netTotal,
      codCharge: 0,
      courierCharge: 0,
    },
    items: [
      {
        product: {
          ...productData,
          selling_price: originalPrice,
        },
        quantity: pcJson.picked_qty,
      },
    ],
  };
}

/**
 * Formats a Checkout model row for the pending orders list response.
 */
function formatPendingCheckout(order, deviceOverride = null) {
  const json = order.toJSON ? order.toJSON() : order;
  const { customer_name, device, source } = resolveCustomerAndDevice(
    json.user,
    deviceOverride,
  );
  const rawPayloadObj = parseJsonSafe(json.payload, {});
  const { payload, totals, amount } = normalizeCheckoutPayload(
    rawPayloadObj,
    json.type,
  );
  const payment_type_label = resolvePaymentTypeLabel(json.type);

  return {
    record_type: "delivery",
    notification_type: NOTIFICATION_TYPES.ORDER_PLACED,
    ...json,
    customer_name,
    device,
    source,
    payment_type_label,
    payment_type_name: payment_type_label,
    amount,
    totals,
    raw_payload: payload,
    raw_payment_payload: parseJsonSafe(json.payment_payload, null),
  };
}

/**
 * Formats a PickAndCollect model row for the pending orders list response.
 */
function formatPendingPickAndCollect(pc, deviceOverride = null) {
  const json = pc.toJSON ? pc.toJSON() : pc;
  const productData = json.product || {
    prod_name: "Unknown",
    selling_price: 0,
    prod_code: json.prod_code,
  };
  const { customer_name, device, source } = resolveCustomerAndDevice(
    json.user,
    deviceOverride,
  );
  const { amount, totals } = computePickAndCollectPricing(json, productData);
  const payment_type_label = resolvePaymentTypeLabel(json.type);

  return {
    record_type: "pick_and_collect",
    notification_type: NOTIFICATION_TYPES.ORDER_PLACED,
    order_id: json.pick_and_collect_id,
    ...json,
    customer_name,
    device,
    source,
    payment_type_label,
    payment_type_name: payment_type_label,
    total_items: 1,
    amount,
    totals,
    raw_payment_payload: parseJsonSafe(json.payment_payload, null),
  };
}

/**
 * GET /api/v1/orders/pending
 * Lists all Checkout (delivery) and Pick & Collect orders whose payment_status is not "success".
 */
exports.getPendingOrders = async (req, res, next) => {
  try {
    const {
      payment_status,
      payment_type,
      type,
      status,
      device,
      order_type,
      start_date,
      end_date,
      location,
      location_name,
    } = req.query;

    const { impossible, clause: paymentClause } =
      buildNonSuccessPaymentClause(payment_status);

    if (impossible) {
      return res.json([]);
    }

    const userInclude = {
      model: User,
      attributes: BASE_USER_ATTRIBUTES,
    };

    if (device) {
      userInclude.where = { platform: device };
      userInclude.required = true;
    }

    const dateFilter = buildDateFilter(start_date, end_date);
    const paymentTypeClause = buildPaymentTypeClause(payment_type ?? type);

    let checkouts = [];
    let pickAndCollects = [];

    if (!order_type || order_type === "delivery") {
      const checkoutWhere = buildOrderWhere({
        paymentClause,
        dateFilter,
        status,
        paymentTypeClause,
        isPickAndCollect: false,
      });

      checkouts = await Checkout.findAll({
        where: checkoutWhere,
        include: [
          userInclude,
          { model: GiftReceiverDetail, as: "giftDetails" },
        ],
        order: [["id", "DESC"]],
      });
    }

    if (!order_type || order_type === "pick_and_collect") {
      const pcWhere = buildOrderWhere({
        paymentClause,
        dateFilter,
        status,
        paymentTypeClause,
        location,
        locationName: location_name,
        isPickAndCollect: true,
      });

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

    const combined = [
      ...checkouts.map((order) => formatPendingCheckout(order, device)),
      ...pickAndCollects.map((pc) => formatPendingPickAndCollect(pc, device)),
    ].sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));

    const finalResults = [];
    const seen = new Set();
    for (const item of combined) {
      const key = `${item.record_type}_${item.id}`;
      if (!seen.has(key)) {
        seen.add(key);
        finalResults.push(item);
      }
    }

    return res.json(finalResults);
  } catch (e) {
    return next(e);
  }
};

/**
 * GET /api/v1/orders/pending/:order_id
 * Retrieves detailed information (including parsed payment_payload) for a single non-success order.
 */
exports.getPendingOrderById = async (req, res, next) => {
  try {
    const { order_id: rawOrderId } = req.params;
    const orderIdValue = Number.isNaN(Number(rawOrderId))
      ? rawOrderId
      : Number(rawOrderId);
    const { clause: paymentClause } = buildNonSuccessPaymentClause(null);

    const checkout = await Checkout.findOne({
      where: {
        [Op.and]: [{ order_id: orderIdValue }, paymentClause],
      },
      include: [
        { model: User, attributes: DETAIL_USER_ATTRIBUTES },
        { model: GiftReceiverDetail, as: "giftDetails" },
      ],
    });

    if (checkout) {
      const json = checkout.toJSON ? checkout.toJSON() : checkout;
      const { customer_name, device, source } = resolveCustomerAndDevice(json.user);
      const rawPayloadObj = parseJsonSafe(json.payload, {});
      const { payload, totals } = normalizeCheckoutPayload(rawPayloadObj, json.type);
      const parsedPaymentPayload = parseJsonSafe(json.payment_payload, null);
      const payment_type_label = resolvePaymentTypeLabel(json.type);

      return res.json({
        record_type: "checkout",
        id: json.id,
        order_id: json.order_id,
        user_id: json.user_id,
        customer_name,
        user: json.user || null,
        device,
        source,
        type: json.type,
        type_name: json.type_name,
        payment_type_label,
        payment_type_name: payment_type_label,
        status: json.status,
        payment_status: json.payment_status,
        payment_payload: parsedPaymentPayload,
        raw_payment_payload: parsedPaymentPayload,
        created_at: json.created_at,
        updated_at: json.updated_at,
        payload_items: payload.items || [],
        totals,
        giftDetails: json.giftDetails || null,
        raw_payload: payload,
      });
    }

    const pickAndCollect = await PickAndCollect.findOne({
      where: {
        [Op.and]: [{ pick_and_collect_id: orderIdValue }, paymentClause],
      },
      include: [
        { model: User, attributes: BASE_USER_ATTRIBUTES },
        {
          model: Product,
          as: "product",
          attributes: ["prod_name", "selling_price", "prod_code"],
        },
      ],
    });

    if (pickAndCollect) {
      const pc = pickAndCollect.toJSON ? pickAndCollect.toJSON() : pickAndCollect;
      const { customer_name, device, source } = resolveCustomerAndDevice(pc.user);
      const productData = pc.product || {
        prod_name: "Unknown",
        selling_price: 0,
        prod_code: pc.prod_code,
      };
      const { totals, items } = computePickAndCollectPricing(pc, productData);
      const parsedPaymentPayload = parseJsonSafe(pc.payment_payload, null);
      const payment_type_label = resolvePaymentTypeLabel(pc.type);

      return res.json({
        record_type: "pick_and_collect",
        id: pc.id,
        order_id: pc.pick_and_collect_id,
        user_id: pc.user_id,
        customer_name,
        user: pc.user || null,
        device,
        source,
        type: pc.type,
        type_name: pc.type_name || "pick & collect",
        payment_type_label,
        payment_type_name: payment_type_label,
        location: pc.location,
        location_name: pc.location_name,
        status: pc.status,
        payment_status: pc.payment_status,
        payment_payload: parsedPaymentPayload,
        raw_payment_payload: parsedPaymentPayload,
        created_at: pc.created_at,
        updated_at: pc.updated_at,
        payload_items: items,
        totals,
      });
    }

    return res.status(404).json({ message: "Pending order not found" });
  } catch (e) {
    return next(e);
  }
};
