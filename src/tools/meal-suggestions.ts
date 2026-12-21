import { z } from "zod";
import { RohlikAPI } from "../rohlik-api.js";
import { getMealCategories, MealType } from "../meal-categories.js";
import { describeMissingOrders, loadOrderDetails } from "../order-loader.js";
import { getMainCategory, ProductCategory } from "../product-categories.js";
import { getItemQuantity, getItemUnitPrice } from "../order-fields.js";
import { getCurrency } from "../locale.js";

interface ProductFrequency {
  productId: string;
  productName: string;
  brand: string;
  frequency: number;
  totalQuantity: number;
  averagePrice?: number;
  category?: string;
}

export function createMealSuggestionsTool(createRohlikAPI: () => RohlikAPI) {
  return {
    name: "get_meal_suggestions",
    definition: {
      title: "Get Meal Suggestions",
      description: "Get smart shopping suggestions for specific meal types (breakfast, lunch, dinner, etc.) based on your purchase history",
      inputSchema: {
        meal_type: z.enum(["breakfast", "lunch", "dinner", "snack", "baking", "drinks", "healthy"])
          .describe("Type of meal or occasion (enum): breakfast, lunch, dinner, snack, baking, drinks, or healthy"),
        items_count: z.number().min(3).max(30).default(10)
          .describe("Number of items to suggest (3-30, default: 10)"),
        orders_to_analyze: z.number().min(1).max(20).default(5)
          .describe("Number of recent orders to analyze (1-20, default: 5)"),
        prefer_frequent: z.boolean().default(true)
          .describe("Prefer items you order frequently (default: true)")
      }
    },
    handler: async (args: {
      meal_type: MealType;
      items_count?: number;
      orders_to_analyze?: number;
      prefer_frequent?: boolean;
    }) => {
      const {
        meal_type,
        items_count = 10,
        orders_to_analyze = 5,
        prefer_frequent = true
      } = args;

      try {
        const api = createRohlikAPI();

        const mealCategories = getMealCategories(meal_type);

        if (!mealCategories) {
          return {
            content: [
              {
                type: "text" as const,
                text: "Meal suggestions are not available for this region yet. Use get_frequent_items to see what you buy most often."
              }
            ],
            isError: true
          };
        }

        const relevantCategories = mealCategories.categories;

        // Fetch order history
        const orderHistory = await api.getOrderHistory(orders_to_analyze);

        if (!orderHistory || (Array.isArray(orderHistory) && orderHistory.length === 0)) {
          return {
            content: [
              {
                type: "text" as const,
                text: "No order history found. I need your past orders to make personalized suggestions."
              }
            ]
          };
        }

        const orders = Array.isArray(orderHistory) ? orderHistory : [orderHistory];

        const loadedOrders = await loadOrderDetails(api, orders);
        const missingOrders = describeMissingOrders(loadedOrders);
        const processedOrders = loadedOrders.details.length;
        const items = loadedOrders.details.flatMap(order => order.products || order.items || []);

        // Order items usually have no categories, so look up the missing ones
        const uncategorizedIds = items
          .filter(item => !item.categories?.length)
          .map(item => item.productId || item.id)
          .filter(Boolean);
        const categoriesById = uncategorizedIds.length > 0
          ? await api.getProductCategories(uncategorizedIds)
          : new Map<string, ProductCategory[]>();

        // Analyze products from relevant categories
        const productMap = new Map<string, ProductFrequency>();

        for (const product of items) {
          const productId = product.productId || product.id;
          const productName = product.productName || product.name;
          const unitPrice = getItemUnitPrice(product);

          if (!productId || !productName) continue;

          const categories: ProductCategory[] = product.categories?.length
            ? product.categories
            : categoriesById.get(String(productId)) ?? [];
          if (!mealCategories.matches(categories.map(cat => cat.name), relevantCategories)) continue;

          const key = `${productId}`;
          const existing = productMap.get(key);

          if (existing) {
            existing.frequency++;
            existing.totalQuantity += getItemQuantity(product);

            if (unitPrice) {
              const currentAvg = existing.averagePrice || 0;
              existing.averagePrice = (currentAvg * (existing.frequency - 1) + unitPrice) / existing.frequency;
            }
          } else {
            productMap.set(key, {
              productId: String(productId),
              productName,
              brand: product.brand || '',
              frequency: 1,
              totalQuantity: getItemQuantity(product),
              averagePrice: unitPrice || 0,
              category: getMainCategory(categories)?.name
            });
          }
        }

        if (productMap.size === 0) {
          return {
            content: [
              {
                type: "text" as const,
                text: `No items found for ${meal_type} in your order history. Try a different meal type or check if you have enough order history.${missingOrders}`
              }
            ]
          };
        }

        // Sort by frequency if preferred, otherwise by recency
        const sortedProducts = Array.from(productMap.values())
          .sort((a, b) => {
            if (prefer_frequent) {
              return b.frequency - a.frequency;
            }
            return b.totalQuantity - a.totalQuantity;
          })
          .slice(0, items_count);

        // Format output
        const mealEmojis: Record<string, string> = {
          breakfast: "🍳",
          lunch: "🍽️",
          dinner: "🍴",
          snack: "🍿",
          baking: "🧁",
          drinks: "🥤",
          healthy: "🥗"
        };

        const emoji = mealEmojis[meal_type] || "🛒";
        const formatItem = (item: ProductFrequency, index: number): string => {
          const brand = item.brand ? ` (${item.brand})` : '';
          const avgPrice = item.averagePrice ? `${item.averagePrice.toFixed(2)} ${getCurrency()}` : 'N/A';
          const category = item.category ? ` • ${item.category}` : '';

          return `${index + 1}. ${item.productName}${brand}${category}
   📊 Ordered ${item.frequency}× • 💰 ${avgPrice} • 🆔 ${item.productId}`;
        };

        const output = `${emoji} ${meal_type.toUpperCase()} SUGGESTIONS
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
📈 Analyzed ${processedOrders} orders • Found ${productMap.size} relevant items${missingOrders}
🎯 Relevant categories: ${relevantCategories.slice(0, 5).join(", ")}${relevantCategories.length > 5 ? '...' : ''}

${prefer_frequent ? '🏆 TOP ITEMS YOU FREQUENTLY ORDER:' : '📦 SUGGESTED ITEMS:'}

${sortedProducts.map(formatItem).join('\n\n')}`;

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
