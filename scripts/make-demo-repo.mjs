#!/usr/bin/env node
/**
 * 生成演示仓库 .tmp/checkout-api（对应设计方案 / 交互原型中的 acme/checkout-api 场景）：
 *   - main 分支：基线（旧折扣链路）
 *   - feat/coupon-stack 分支：改为优惠券叠加（apply 重写、mergeTier 新增、applySingle 复用、revalidate 形成调用环）
 * 仓库内自带 .review-graph.yml（默认规则：src/test/**、**\/*Test.java 作为上游排除；**\/generated/** 作为变更对象排除）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const repoDir = path.join(root, '.tmp', 'checkout-api');

const P = 'src/main/java/com/acme/checkout';
const T = 'src/test/java/com/acme/checkout';

/* ---------------------------------- 公共文件（两分支一致） ---------------------------------- */

const shared = {
  '.review-graph.yml': `version: 1
exclude:
  asUpstream:
    enabled: true
    patterns:
      - src/test/**
      - "**/*Test.java"
  asChanged:
    enabled: true
    patterns:
      - "**/generated/**"
view:
  upstreamDepth: 2
`,

  [`${P}/model/Customer.java`]: `package com.acme.checkout.model;

public class Customer {
  private final String id;
  private final String tier;

  public Customer(String id, String tier) {
    this.id = id;
    this.tier = tier;
  }

  public String id() {
    return id;
  }

  public String tier() {
    return tier;
  }
}
`,

  [`${P}/model/OrderItem.java`]: `package com.acme.checkout.model;

import java.math.BigDecimal;

public record OrderItem(String sku, BigDecimal price, int qty) {
}
`,

  [`${P}/model/Order.java`]: `package com.acme.checkout.model;

import com.acme.checkout.pricing.Coupon;
import java.math.BigDecimal;
import java.util.List;

public class Order {
  private final String id;
  private final Customer customer;
  private final List<OrderItem> items;
  private final List<Coupon> coupons;
  private final BigDecimal subtotal;

  public Order(String id, Customer customer, List<OrderItem> items, List<Coupon> coupons) {
    this.id = id;
    this.customer = customer;
    this.items = items;
    this.coupons = coupons;
    BigDecimal sum = BigDecimal.ZERO;
    for (OrderItem item : items) {
      sum = sum.add(item.price().multiply(BigDecimal.valueOf(item.qty())));
    }
    this.subtotal = sum;
  }

  public String id() {
    return id;
  }

  public Customer customer() {
    return customer;
  }

  public List<OrderItem> items() {
    return items;
  }

  public List<Coupon> coupons() {
    return coupons;
  }

  public BigDecimal subtotal() {
    return subtotal;
  }

  public String currency() {
    return "USD";
  }
}
`,

  [`${P}/model/Money.java`]: `package com.acme.checkout.model;

import java.math.BigDecimal;

public record Money(
    BigDecimal subtotal,
    BigDecimal shipping,
    BigDecimal tax,
    BigDecimal total
) {
}
`,

  [`${P}/model/Quote.java`]: `package com.acme.checkout.model;

import java.math.BigDecimal;

public class Quote {
  private final BigDecimal subtotal;
  private final BigDecimal total;
  private final String currency;

  public Quote(BigDecimal subtotal, BigDecimal total, String currency) {
    this.subtotal = subtotal;
    this.total = total;
    this.currency = currency;
  }

  public BigDecimal subtotal() {
    return subtotal;
  }

  public BigDecimal total() {
    return total;
  }

  public String currency() {
    return currency;
  }
}
`,

  [`${P}/pricing/Coupon.java`]: `package com.acme.checkout.pricing;

import java.math.BigDecimal;

public class Coupon {
  private final String code;
  private final int priority;
  private final boolean enabled;
  private final boolean stackable;
  private final boolean exclusive;
  private final BigDecimal rate;

  public Coupon(String code, int priority, boolean enabled, boolean stackable, boolean exclusive, BigDecimal rate) {
    this.code = code;
    this.priority = priority;
    this.enabled = enabled;
    this.stackable = stackable;
    this.exclusive = exclusive;
    this.rate = rate;
  }

  public String code() {
    return code;
  }

  public int priority() {
    return priority;
  }

  public boolean enabled() {
    return enabled;
  }

  public boolean stackable() {
    return stackable;
  }

  public boolean exclusive() {
    return exclusive;
  }

  public boolean isEnabled() {
    return enabled;
  }

  public boolean isExclusive() {
    return exclusive;
  }

  public BigDecimal rate(PricingContext ctx) {
    return rate;
  }
}
`,

  [`${P}/pricing/AppliedCoupon.java`]: `package com.acme.checkout.pricing;

import java.math.BigDecimal;

public record AppliedCoupon(String code, BigDecimal discount) {
}
`,

  [`${P}/pricing/CouponTier.java`]: `package com.acme.checkout.pricing;

import java.util.List;

public record CouponTier(
    List<Coupon> ordered,
    Coupon primary,
    boolean exclusive
) {
}
`,

  [`${P}/pricing/PricingContext.java`]: `package com.acme.checkout.pricing;

import com.acme.checkout.model.Order;
import java.math.BigDecimal;

public class PricingContext {
  private final String region;
  private final BigDecimal legacyRate;
  private final BigDecimal maxDiscount;
  private final Order order;

  public PricingContext(String region, BigDecimal legacyRate, BigDecimal maxDiscount, Order order) {
    this.region = region;
    this.legacyRate = legacyRate;
    this.maxDiscount = maxDiscount;
    this.order = order;
  }

  public String region() {
    return region;
  }

  public BigDecimal legacyRate() {
    return legacyRate;
  }

  public BigDecimal maxDiscount() {
    return maxDiscount;
  }

  public Order order() {
    return order;
  }
}
`,

  [`${P}/pricing/PricingException.java`]: `package com.acme.checkout.pricing;

public class PricingException extends RuntimeException {
  public PricingException(String message) {
    super(message);
  }
}
`,

  [`${P}/pricing/CouponStrategy.java`]: `package com.acme.checkout.pricing;

import com.acme.checkout.model.Order;
import java.util.List;

public interface CouponStrategy {
  CouponStackResult apply(Order order, List<Coupon> coupons, PricingContext ctx);
}
`,

  [`${P}/pricing/CouponStrategyRegistry.java`]: `package com.acme.checkout.pricing;

import java.util.List;
import java.util.Map;

public class CouponStrategyRegistry {
  private final Map<String, CouponStrategy> strategies = Map.of(
      "default", new CouponStack()
  );

  public CouponStrategy resolve(String region, List<Coupon> coupons) {
    return strategies.getOrDefault(region, strategies.get("default"));
  }
}
`,

  [`${P}/tax/TaxTable.java`]: `package com.acme.checkout.tax;

import com.acme.checkout.pricing.PricingContext;
import java.math.BigDecimal;

public class TaxTable {
  public BigDecimal rateFor(PricingContext ctx) {
    if ("EU".equals(ctx.region())) {
      return new BigDecimal("0.19");
    }
    return new BigDecimal("0.08");
  }
}
`,

  [`${P}/pricing/OrderTotalCalculator.java`]: `package com.acme.checkout.pricing;

import com.acme.checkout.model.Money;
import com.acme.checkout.model.Order;
import com.acme.checkout.tax.TaxTable;
import java.math.BigDecimal;
import java.util.List;

public class OrderTotalCalculator {
  private final TaxTable taxTable;
  private final CouponStack couponStack = new CouponStack();

  public OrderTotalCalculator(TaxTable taxTable) {
    this.taxTable = taxTable;
  }

  public Money calculate(Order order, PricingContext ctx) {
    BigDecimal shipping = shippingFor(order, ctx);
    List<com.acme.checkout.model.OrderItem> items = order.items();
    BigDecimal subtotal = items.stream()
        .map((com.acme.checkout.model.OrderItem item) -> item.price().multiply(BigDecimal.valueOf(item.qty())))
        .reduce(BigDecimal.ZERO, BigDecimal::add);
    BigDecimal taxable = subtotal.add(shipping);
    return new Money(
        subtotal,
        shipping,
        taxFor(taxable, ctx),
        taxable.add(taxFor(taxable, ctx))
    );
  }

  private BigDecimal shippingFor(Order order, PricingContext ctx) {
    if (order.subtotal().compareTo(new BigDecimal("75")) >= 0) {
      return BigDecimal.ZERO;
    }
    return new BigDecimal("6.99");
  }

  private BigDecimal taxFor(BigDecimal taxable, PricingContext ctx) {
    return taxable.multiply(taxTable.rateFor(ctx)).setScale(2);
  }
}
`,

  [`${P}/service/PricingService.java`]: `package com.acme.checkout.service;

import com.acme.checkout.model.Money;
import com.acme.checkout.model.Order;
import com.acme.checkout.model.OrderItem;
import com.acme.checkout.model.Quote;
import com.acme.checkout.pricing.OrderTotalCalculator;
import com.acme.checkout.pricing.PricingContext;
import com.acme.checkout.tax.TaxTable;
import java.math.BigDecimal;

public class PricingService {
  private final TaxTable taxTable;

  public PricingService(TaxTable taxTable) {
    this.taxTable = taxTable;
  }

  public Quote quote(Order order, PricingContext ctx) {
    Order normalized = normalizeOrder(order);
    BigDecimal subtotal = normalized.items().stream()
        .map((OrderItem item) -> item.price().multiply(BigDecimal.valueOf(item.qty())))
        .reduce(BigDecimal.ZERO, BigDecimal::add);
    OrderTotalCalculator calculator = new OrderTotalCalculator(taxTable);
    Money total = calculator.calculate(normalized, ctx);
    return new Quote(subtotal, total.total(), normalized.currency());
  }

  private Order normalizeOrder(Order order) {
    return order;
  }
}
`,

  [`${P}/api/CheckoutController.java`]: `package com.acme.checkout.api;

import com.acme.checkout.model.Order;
import com.acme.checkout.model.Quote;
import com.acme.checkout.pricing.PricingContext;
import com.acme.checkout.service.PricingService;

public class CheckoutController {
  private final PricingService pricingService;

  public CheckoutController(PricingService pricingService) {
    this.pricingService = pricingService;
  }

  public Quote submit(Order order, PricingContext ctx) {
    return pricingService.quote(order, ctx);
  }

  public Quote preview(Order order, PricingContext ctx) {
    Quote quote = pricingService.quote(order, ctx);
    return quote;
  }
}
`,

  [`${P}/queue/CartPricingWorker.java`]: `package com.acme.checkout.queue;

import com.acme.checkout.model.Order;
import com.acme.checkout.pricing.PricingContext;
import com.acme.checkout.service.PricingService;

public class CartPricingWorker {
  private final PricingService pricingService;

  public CartPricingWorker(PricingService pricingService) {
    this.pricingService = pricingService;
  }

  public void onMessage(Order order, PricingContext ctx) {
    pricingService.quote(order, ctx);
  }
}
`,

  [`${P}/jobs/OrderReplayJob.java`]: `package com.acme.checkout.jobs;

import com.acme.checkout.model.Order;
import com.acme.checkout.pricing.PricingContext;
import com.acme.checkout.service.PricingService;

public class OrderReplayJob {
  private final PricingService pricingService;

  public OrderReplayJob(PricingService pricingService) {
    this.pricingService = pricingService;
  }

  public void run(Order order, PricingContext ctx) {
    pricingService.quote(order, ctx);
  }
}
`,

  [`${P}/legacy/LegacyRefundJob.java`]: `package com.acme.checkout.legacy;

import com.acme.checkout.model.Order;
import com.acme.checkout.model.Quote;
import com.acme.checkout.pricing.PricingContext;

public class LegacyRefundJob {
  private final LegacyPricingAdapter adapter;

  public LegacyRefundJob(LegacyPricingAdapter adapter) {
    this.adapter = adapter;
  }

  public Quote run(Order order, PricingContext ctx) {
    return adapter.quote(order, ctx);
  }
}
`,

  [`${P}/pricing/CouponCodeNormalizer.java`]: `package com.acme.checkout.pricing;

public final class CouponCodeNormalizer {
  private CouponCodeNormalizer() {
  }

  public static String normalizeCouponCode(String raw) {
    return raw.trim().toUpperCase();
  }
}
`,

  [`${P}/config/FeatureFlags.java`]: `package com.acme.checkout.config;

public final class FeatureFlags {
  private FeatureFlags() {
  }

  public static final String BUILD_CHANNEL = "stable";

}
`,

  [`${P}/generated/GeneratedPricingMatrix.java`]: `// AUTO-GENERATED — do not edit
package com.acme.checkout.generated;

public final class GeneratedPricingMatrix {
  public record Rate(int base, double tax) {
  }

  public static final Rate US = new Rate(1200, 0.08);
  public static final Rate EU = new Rate(1100, 0.19);
}
`,

  [`${P}/receipt/ReceiptFormatter.java`]: `package com.acme.checkout.receipt;

import com.acme.checkout.pricing.AppliedCoupon;
import java.math.RoundingMode;
import java.util.List;
import java.util.stream.Stream;

public class ReceiptFormatter {
  public static List<String> formatReceiptCoupons(List<AppliedCoupon> applied) {
    return applied.stream().map((AppliedCoupon coupon) -> {
      String label = coupon.code().toUpperCase();
      String amount = "-" + coupon.discount().setScale(2, RoundingMode.HALF_UP);
      return label + " " + amount;
    }).toList();
  }
}
`,

  [`${T}/receipt/ReceiptFormatterTest.java`]: `package com.acme.checkout.receipt;

import com.acme.checkout.pricing.AppliedCoupon;
import java.math.BigDecimal;
import java.util.List;
import org.junit.jupiter.api.Assertions;
import org.junit.jupiter.api.Test;

class ReceiptFormatterTest {
  @Test
  void formatsStackedCoupons() {
    List<String> lines = ReceiptFormatter.formatReceiptCoupons(
        List.of(new AppliedCoupon("SAVE10", new BigDecimal("1.50")))
    );
    Assertions.assertFalse(lines.isEmpty());
  }
}
`,

  [`${T}/pricing/CouponStackTest.java`]: `package com.acme.checkout.pricing;

import com.acme.checkout.model.Customer;
import com.acme.checkout.model.Order;
import java.math.BigDecimal;
import java.util.List;
import org.junit.jupiter.api.Assertions;
import org.junit.jupiter.api.Test;

class CouponStackTest {
  @Test
  void stacksThreeCoupons() {
    CouponStack stack = new CouponStack();
    Order order = new Order("o-1", new Customer("c-1", "vip"), List.of(), List.of());
    PricingContext ctx = new PricingContext("US", new BigDecimal("0.10"), new BigDecimal("20"), order);
    CouponStackResult result = stack.apply(order, List.of(), ctx);
    Assertions.assertTrue(result.total().signum() >= 0);
  }
}
`,
};

/* ---------------------------------- main（base）分支 ---------------------------------- */

const base = {
  [`${P}/legacy/LegacyDiscount.java`]: `package com.acme.checkout.legacy;

import com.acme.checkout.model.Order;
import com.acme.checkout.pricing.PricingContext;
import java.math.BigDecimal;
import java.math.RoundingMode;
import java.util.List;

public class LegacyDiscount {
  public BigDecimal compute(Order order, PricingContext ctx) {
    BigDecimal base = order.subtotal().multiply(ctx.legacyRate());
    BigDecimal rounded = base.setScale(2, RoundingMode.HALF_UP);
    BigDecimal capped = rounded.min(ctx.maxDiscount());

    if ("vip".equals(order.customer().tier())) {
      return capped.multiply(new BigDecimal("1.1")).min(ctx.maxDiscount());
    }

    return capped;
  }
}
`,

  [`${P}/legacy/LegacyPricingAdapter.java`]: `package com.acme.checkout.legacy;

import com.acme.checkout.model.Order;
import com.acme.checkout.model.Quote;
import com.acme.checkout.pricing.CouponStackResult;
import com.acme.checkout.pricing.CouponStrategy;
import com.acme.checkout.pricing.CouponStrategyRegistry;
import com.acme.checkout.pricing.PricingContext;
import java.math.BigDecimal;
import java.util.Map;
import java.util.logging.Logger;

public class LegacyPricingAdapter {
  private static final Logger logger = Logger.getLogger(LegacyPricingAdapter.class.getName());
  private final LegacyDiscount legacyDiscount = new LegacyDiscount();
  private final CouponStrategyRegistry registry = new CouponStrategyRegistry();

  public Quote quote(Order order, PricingContext ctx) {
    BigDecimal discount = legacyDiscount.compute(order, ctx);
    BigDecimal total = order.subtotal().subtract(discount).max(BigDecimal.ZERO);
    logger.info("legacy quote", Map.of("orderId", order.id(), "total", total));
    return new Quote(
        total,
        discount,
        "legacy"
    );
  }
}
`,

  [`${P}/pricing/CouponStack.java`]: `package com.acme.checkout.pricing;

import com.acme.checkout.model.Order;
import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;

public class CouponStack implements CouponStrategy {
  public CouponStackResult apply(Order order, List<Coupon> coupons, PricingContext ctx) {
    List<Coupon> eligible = coupons.stream().filter(Coupon::isEnabled).toList();
    if (eligible.isEmpty()) {
      return new CouponStackResult(order.subtotal(), List.of());
    }

    BigDecimal total = order.subtotal();
    List<AppliedCoupon> applied = new ArrayList<>();

    for (Coupon coupon : eligible) {
      BigDecimal discount = computeDiscount(coupon, total, ctx);
      total = total.subtract(discount).max(BigDecimal.ZERO);
      applied.add(new AppliedCoupon(coupon.code(), discount));
    }

    return new CouponStackResult(total, applied);
  }

  private CouponStackResult applySingle(Coupon primary, Order order, PricingContext ctx) {
    BigDecimal discount = computeDiscount(primary, order.subtotal(), ctx);
    BigDecimal total = order.subtotal().subtract(discount).max(BigDecimal.ZERO);
    return new CouponStackResult(total, List.of(new AppliedCoupon(primary.code(), discount)), true, 1);
  }

  private BigDecimal computeDiscount(Coupon coupon, BigDecimal total, PricingContext ctx) {
    return total.multiply(coupon.rate(ctx)).min(ctx.maxDiscount());
  }

  private boolean isTierConsistent(Coupon coupon, PricingContext ctx) {
    return coupon != null && coupon.stackable();
  }

  private void revalidate(List<Coupon> coupons, PricingContext ctx) {
    List<Coupon> active = coupons.stream()
        .filter((Coupon c) -> c.enabled() && c.stackable())
        .toList();
    for (Coupon coupon : active) {
      if (!isTierConsistent(coupon, ctx)) {
        throw new PricingException("tier conflict: " + coupon.code());
      }
    }
    // 校验后重算整单：回到 apply，形成调用环
    this.apply(ctx.order(), active, ctx);
  }
}
`,

  [`${P}/pricing/CouponStackResult.java`]: `package com.acme.checkout.pricing;

import java.math.BigDecimal;
import java.util.List;

public record CouponStackResult(
    BigDecimal total,
    List<AppliedCoupon> applied
) {
}
`,
};

/* ---------------------------------- feat/coupon-stack（head）覆盖内容 ---------------------------------- */

const head = {
  [`${P}/pricing/CouponStack.java`]: `package com.acme.checkout.pricing;

import com.acme.checkout.model.Order;
import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;

public class CouponStack implements CouponStrategy {
  public CouponStackResult apply(Order order, List<Coupon> coupons, PricingContext ctx) {
    List<Coupon> eligible = coupons.stream().filter(Coupon::isEnabled).toList();
    if (eligible.isEmpty()) {
      return new CouponStackResult(order.subtotal(), List.of(), false, 0);
    }

    CouponTier tiers = mergeTier(eligible, ctx);
    if (tiers.exclusive()) {
      return applySingle(tiers.primary(), order, ctx);
    }

    BigDecimal total = order.subtotal();
    List<AppliedCoupon> applied = new ArrayList<>();

    for (Coupon tier : tiers.ordered()) {
      BigDecimal discount = computeDiscount(tier, total, ctx);
      total = total.subtract(discount).max(BigDecimal.ZERO);
      applied.add(new AppliedCoupon(tier.code(), discount));
    }

    return new CouponStackResult(total, applied, false, applied.size());
  }

  private CouponTier mergeTier(List<Coupon> coupons, PricingContext ctx) {
    List<Coupon> ordered = coupons.stream()
        .sorted(Comparator.comparingInt(Coupon::priority).reversed())
        .toList();
    Coupon exclusive = ordered.stream().filter(Coupon::isExclusive).findFirst().orElse(null);
    boolean exclusiveMode = exclusive != null;

    if (exclusiveMode) {
      return new CouponTier(List.of(exclusive), exclusive, true);
    }

    revalidate(ordered, ctx);

    return new CouponTier(
        ordered,
        ordered.get(0),
        false
    );
  }

  private CouponStackResult applySingle(Coupon primary, Order order, PricingContext ctx) {
    BigDecimal discount = computeDiscount(primary, order.subtotal(), ctx);
    BigDecimal total = order.subtotal().subtract(discount).max(BigDecimal.ZERO);
    return new CouponStackResult(total, List.of(new AppliedCoupon(primary.code(), discount)), true, 1);
  }

  private BigDecimal computeDiscount(Coupon coupon, BigDecimal total, PricingContext ctx) {
    return total.multiply(coupon.rate(ctx)).min(ctx.maxDiscount());
  }

  private boolean isTierConsistent(Coupon coupon, PricingContext ctx) {
    return coupon != null && coupon.stackable();
  }

  private void revalidate(List<Coupon> coupons, PricingContext ctx) {
    List<Coupon> active = coupons.stream()
        .filter((Coupon c) -> c.enabled() && c.stackable())
        .toList();
    for (Coupon coupon : active) {
      if (!isTierConsistent(coupon, ctx)) {
        throw new PricingException("tier conflict: " + coupon.code());
      }
    }
    // 校验后重算整单：回到 apply，形成调用环
    this.apply(ctx.order(), active, ctx);
  }
}
`,

  [`${P}/pricing/CouponStackResult.java`]: `package com.acme.checkout.pricing;

import java.math.BigDecimal;
import java.util.List;

public record CouponStackResult(
    BigDecimal total,
    List<AppliedCoupon> applied,
    boolean exclusive,
    int stackSize
) {
}
`,

  [`${P}/pricing/OrderTotalCalculator.java`]: `package com.acme.checkout.pricing;

import com.acme.checkout.model.Money;
import com.acme.checkout.model.Order;
import com.acme.checkout.tax.TaxTable;
import java.math.BigDecimal;
import java.util.List;

public class OrderTotalCalculator {
  private final TaxTable taxTable;
  private final CouponStack couponStack = new CouponStack();

  public OrderTotalCalculator(TaxTable taxTable) {
    this.taxTable = taxTable;
  }

  public Money calculate(Order order, PricingContext ctx) {
    BigDecimal shipping = shippingFor(order, ctx);
    List<com.acme.checkout.model.OrderItem> items = order.items();
    BigDecimal subtotal = items.stream()
        .map((com.acme.checkout.model.OrderItem item) -> item.price().multiply(BigDecimal.valueOf(item.qty())))
        .reduce(BigDecimal.ZERO, BigDecimal::add);
    CouponStackResult pricing = couponStack.apply(order, order.coupons(), ctx);
    BigDecimal discounted = pricing.total();
    BigDecimal taxable = discounted.add(shipping);
    BigDecimal tax = taxFor(taxable, ctx);
    return new Money(
        subtotal,
        shipping,
        tax,
        taxable.add(tax)
    );
  }

  private BigDecimal shippingFor(Order order, PricingContext ctx) {
    if (order.subtotal().compareTo(new BigDecimal("75")) >= 0) {
      return BigDecimal.ZERO;
    }
    return new BigDecimal("6.99");
  }

  private BigDecimal taxFor(BigDecimal taxable, PricingContext ctx) {
    return taxable.multiply(taxTable.rateFor(ctx)).setScale(2);
  }
}
`,

  [`${P}/legacy/LegacyDiscount.java`]: `package com.acme.checkout.legacy;

import com.acme.checkout.model.Order;
import com.acme.checkout.pricing.PricingContext;
import java.math.BigDecimal;
import java.math.RoundingMode;
import java.util.List;

public class LegacyDiscount {
}
`,

  [`${P}/legacy/LegacyPricingAdapter.java`]: `package com.acme.checkout.legacy;

import com.acme.checkout.model.Order;
import com.acme.checkout.model.Quote;
import com.acme.checkout.pricing.CouponStackResult;
import com.acme.checkout.pricing.CouponStrategy;
import com.acme.checkout.pricing.CouponStrategyRegistry;
import com.acme.checkout.pricing.PricingContext;
import java.math.BigDecimal;
import java.util.Map;
import java.util.logging.Logger;

public class LegacyPricingAdapter {
  private static final Logger logger = Logger.getLogger(LegacyPricingAdapter.class.getName());
  private final LegacyDiscount legacyDiscount = new LegacyDiscount();
  private final CouponStrategyRegistry registry = new CouponStrategyRegistry();

  public Quote quote(Order order, PricingContext ctx) {
    CouponStrategy strategy = registry.resolve(ctx.region(), order.coupons());
    CouponStackResult result = strategy.apply(order, order.coupons(), ctx);
    BigDecimal total = result.total();
    logger.info("legacy quote", Map.of("orderId", order.id(), "total", total));
    return new Quote(
        total,
        order.subtotal().subtract(total),
        "strategy"
    );
  }
}
`,

  [`${P}/pricing/CouponCodeNormalizer.java`]: `package com.acme.checkout.pricing;

public final class CouponCodeNormalizer {
  private CouponCodeNormalizer() {
  }

  public static String normalizeCouponCode(String raw) {
    String trimmed = raw.trim().toUpperCase();
    return trimmed.replaceAll("[^A-Z0-9_-]", "");
  }
}
`,

  [`${P}/receipt/ReceiptFormatter.java`]: `package com.acme.checkout.receipt;

import com.acme.checkout.pricing.AppliedCoupon;
import java.math.RoundingMode;
import java.util.List;
import java.util.stream.Stream;

public class ReceiptFormatter {
  public static List<String> formatReceiptCoupons(List<AppliedCoupon> applied) {
    List<String> lines = applied.stream().map((AppliedCoupon coupon) -> {
      String label = coupon.code().toUpperCase();
      String amount = "-" + coupon.discount().setScale(2, RoundingMode.HALF_UP);
      return (applied.indexOf(coupon) + 1) + ". " + label + " " + amount;
    }).toList();

    return Stream.concat(Stream.of("Coupons stacked at checkout"), lines.stream()).toList();
  }
}
`,

  [`${P}/config/FeatureFlags.java`]: `package com.acme.checkout.config;

public final class FeatureFlags {
  private FeatureFlags() {
  }

  public static final String BUILD_CHANNEL = "stable";

  public static final boolean COUPON_STACK_V2 =
      !"false".equals(System.getenv("COUPON_STACK_V2"))
          && !"test".equals(System.getenv("APP_ENV"));
}
`,

  [`${P}/generated/GeneratedPricingMatrix.java`]: `// AUTO-GENERATED — do not edit
package com.acme.checkout.generated;

public final class GeneratedPricingMatrix {
  public record Rate(int base, double tax) {
  }

  public static final Rate US = new Rate(1400, 0.08);
  public static final Rate EU = new Rate(1100, 0.19);
  public static final Rate UK = new Rate(1150, 0.20);
}
`,
};

/* ---------------------------------- 写文件 / 提交 ---------------------------------- */

function rmrf(p) {
  fs.rmSync(p, { recursive: true, force: true });
}

function writeFile(rel, content) {
  const abs = path.join(repoDir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
}

function git(args, opts = {}) {
  return execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts });
}

rmrf(repoDir);
fs.mkdirSync(repoDir, { recursive: true });
git(['init', '-b', 'main']);
git(['config', 'user.email', 'demo@acme.example']);
git(['config', 'user.name', 'Acme Demo']);
git(['config', 'commit.gpgsign', 'false']);
try {
  git(['remote', 'add', 'origin', 'git@github.com:acme/checkout-api.git']);
} catch {
  git(['remote', 'set-url', 'origin', 'git@github.com:acme/checkout-api.git']);
}
try {
  git(['remote', 'add', 'origin', 'git@github.com:acme/checkout-api.git']);
} catch {
  git(['remote', 'set-url', 'origin', 'git@github.com:acme/checkout-api.git']);
}

for (const [rel, content] of Object.entries({ ...shared, ...base })) writeFile(rel, content);
git(['add', '-A']);
git(['commit', '-q', '-m', 'chore: baseline checkout pricing pipeline']);

git(['checkout', '-q', '-b', 'feat/coupon-stack']);
for (const [rel, content] of Object.entries(head)) writeFile(rel, content);
git(['add', '-A']);
git(['commit', '-q', '-m', 'feat(pricing): stack coupons and retire legacy discount']);

const log = git(['log', '--oneline', '--all', '--decorate']);
const stat = git(['diff', '--stat', 'main...HEAD']);
console.log(`demo repo ready: ${repoDir}`);
console.log(log.trim());
console.log('---');
console.log(stat.trim());
