import { z } from "zod";
import { RohlikAPI } from "../rohlik-api.js";
import { describeMissingOrders, loadOrderDetails } from "../order-loader.js";
import { getMainCategory } from "../product-categories.js";
import { getItemQuantity, getItemUnitPrice, getOrderDate } from "../order-fields.js";
import { getCurrency } from "../locale.js";

interface ProductFrequency {
  productId: string;
  productName: string;
  brand: string;
  frequency: number;
  totalQuantity: number;
  lastOrderDate?: string;
  averagePrice?: number;
  category?: string;
  categoryId?: number;
}

interface CategoryStats {
  categoryName: string;
  categoryId: number;
  products: ProductFrequency[];
}

export function createFrequentItemsTool(createRohlikAPI: () => RohlikAPI) {
  return {
    name: "get_frequent_items",
    definition: {
      title: "Get Frequent Items",
      description: "Analyze your order history to find the most frequently purchased items",
      inputSchema: {
        orders_to_analyze: z.number().min(1).max(20).default(5).describe("Number of recent orders to analyze (1-20, default: 5)"),
        top_items: z.number().min(3).max(30).default(10).describe("Number of top items to return overall (3-30, default: 10)"),
        top_per_category: z.number().min(1).max(20).default(10).describe("Number of top items to show per category (1-20, default: 10)"),
        show_categories: z.boolean().default(true).describe("Whether to show per-category breakdown (default: true)")
      }
    },
    handler: async (args: { orders_to_analyze?: number; top_items?: number; top_per_category?: number; show_categories?: boolean }) => {
      const { orders_to_analyze = 5, top_items = 10, top_per_category = 10, show_categories = true } = args;

      try {
        const api = createRohlikAPI();

        // Step 1: Get order history
        const orderHistory = await api.getOrderHistory(orders_to_analyze);

        if (!orderHistory || (Array.isArray(orderHistory) && orderHistory.length === 0)) {
          return {
            content: [
              {
                type: "text" as const,
                text: "No order history found. You need to have past orders to analyze frequent items."
              }
            ]
          };
        }

        const orders = Array.isArray(orderHistory) ? orderHistory : [orderHistory];

        // Step 2: Get detailed information for each order
        const loadedOrders = await loadOrderDetails(api, orders);
        const missingOrders = describeMissingOrders(loadedOrders);
        const processedOrders = loadedOrders.details.length;
        const productMap = new Map<string, ProductFrequency>();
        let totalProducts = 0;

        for (const orderDetail of loadedOrders.details) {
          const products = orderDetail.products || orderDetail.items || [];
          const orderDate = getOrderDate(orderDetail);

          for (const product of products) {
            const productId = product.productId || product.id;
            const productName = product.productName || product.name;
            const unitPrice = getItemUnitPrice(product);

            if (!productId || !productName) continue;

            totalProducts++;
            const key = `${productId}`;
            const existing = productMap.get(key);

            if (existing) {
              existing.frequency++;
              existing.totalQuantity += getItemQuantity(product);

              // Update average price
              if (unitPrice) {
                const currentAvg = existing.averagePrice || 0;
                existing.averagePrice = (currentAvg * (existing.frequency - 1) + unitPrice) / existing.frequency;
              }

              // Update last order date if newer
              if (orderDate && (!existing.lastOrderDate || orderDate > existing.lastOrderDate)) {
                existing.lastOrderDate = orderDate;
              }
            } else {
              const mainCategory = getMainCategory(product.categories || []);
              productMap.set(key, {
                productId: String(productId),
                productName,
                brand: product.brand || '',
                frequency: 1,
                totalQuantity: getItemQuantity(product),
                lastOrderDate: orderDate,
                averagePrice: unitPrice || 0,
                category: mainCategory?.name,
                categoryId: mainCategory?.id
              });
            }
          }
        }

        // Step 3: Sort by frequency and get top items
        const sortedProducts = Array.from(productMap.values())
          .sort((a, b) => b.frequency - a.frequency)
          .slice(0, top_items);

        if (sortedProducts.length === 0) {
          return {
            content: [
              {
                type: "text" as const,
                text: `Analyzed ${processedOrders} orders but found no products. This might be due to API changes or data format issues.${missingOrders}`
              }
            ]
          };
        }

        // Step 4: Look up missing categories. The result is still useful without them.
        const shownProducts = show_categories ? Array.from(productMap.values()) : sortedProducts;
        const uncategorized = shownProducts.filter(product => !product.category);

        if (uncategorized.length > 0) {
          try {
            const categoriesById = await api.getProductCategories(uncategorized.map(product => product.productId));
            for (const product of uncategorized) {
              const mainCategory = getMainCategory(categoriesById.get(product.productId) ?? []);
              product.category = mainCategory?.name;
              product.categoryId = mainCategory?.id;
            }
          } catch (error) {
            console.error('Failed to load product categories:', error);
          }
        }

        // Step 5: Group by category
        const categoryMap = new Map<number, CategoryStats>();

        for (const product of Array.from(productMap.values())) {
          const catId = product.categoryId || 0;
          const catName = product.category || 'Uncategorized';

          if (!categoryMap.has(catId)) {
            categoryMap.set(catId, {
              categoryId: catId,
              categoryName: catName,
              products: []
            });
          }

          categoryMap.get(catId)!.products.push(product);
        }

        // Sort products within each category
        for (const category of categoryMap.values()) {
          category.products.sort((a, b) => b.frequency - a.frequency);
        }

        // Step 6: Format output
        const formatItem = (item: ProductFrequency, index: number, showCategory: boolean = false): string => {
          const brand = item.brand ? ` (${item.brand})` : '';
          const avgPrice = item.averagePrice ? `${item.averagePrice.toFixed(2)} ${getCurrency()}` : 'N/A';
          const lastOrder = item.lastOrderDate ? new Date(item.lastOrderDate).toLocaleDateString() : 'N/A';
          const category = showCategory ? ` • ${item.category || 'Uncategorized'}` : '';

          return `${index + 1}. ${item.productName}${brand}${category}
   📊 ${item.frequency}× orders • ${item.totalQuantity} units • 💰 Avg: ${avgPrice} • 📅 Last: ${lastOrder}
   🆔 ${item.productId}`;
        };

        // Build overall top items section
        let output = `🛒 MOST FREQUENTLY PURCHASED ITEMS
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
📈 Analysis: ${processedOrders} orders • ${totalProducts} total items${missingOrders}

🏆 TOP ${sortedProducts.length} OVERALL:

${sortedProducts.map((item, idx) => formatItem(item, idx, true)).join('\n\n')}`;

        // Add category breakdown if requested
        if (show_categories) {
          // Sort categories by total frequency
          const sortedCategories = Array.from(categoryMap.values())
            .sort((a, b) => {
              const aTotal = a.products.reduce((sum, p) => sum + p.frequency, 0);
              const bTotal = b.products.reduce((sum, p) => sum + p.frequency, 0);
              return bTotal - aTotal;
            });

          output += '\n\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n📂 TOP ITEMS BY CATEGORY:\n';

          for (const category of sortedCategories) {
            const topCategoryProducts = category.products.slice(0, top_per_category);
            const totalCategoryFrequency = category.products.reduce((sum, p) => sum + p.frequency, 0);

            output += `\n\n📦 ${category.categoryName.toUpperCase()} (${totalCategoryFrequency} total orders)\n${'─'.repeat(40)}\n`;
            output += topCategoryProducts.map((item, idx) => formatItem(item, idx, false)).join('\n\n');
          }
        }

        output += '\n\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n💡 Tip: Use product IDs with add_to_cart to quickly reorder your favorites!';

        return {
          content: [
            {
              type: "text" as const,
              text: output
            }
          ]
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text" as const,
              text: error instanceof Error ? error.message : String(error)
            }
          ],
          isError: true
        };
      }
    }
  };
}
