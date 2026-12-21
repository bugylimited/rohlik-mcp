import fetch from 'node-fetch';
import { Product, SearchResult, CartContent, RohlikCredentials, RohlikAPIResponse, AccountData } from './types.js';
import { getAcceptLanguage } from './locale.js';
import { FileCache } from './cache.js';
import { ProductCategory } from './product-categories.js';

const BASE_URL = process.env.ROHLIK_BASE_URL || 'https://www.rohlik.cz';

const AUTH_COOKIE = 'rhl_auth';

const CATEGORY_BATCH_SIZE = 50;

// Log in again after this time even if the stored session still looks valid
const MAX_SESSION_AGE_MS = 6 * 60 * 60 * 1000;

export class RohlikAPIError extends Error {
  constructor(message: string, public status?: number) {
    super(message);
    this.name = 'RohlikAPIError';
  }
}

/**
 * Merge Set-Cookie headers into a `Cookie` request header value.
 *
 * Each Set-Cookie entry is reduced to its `name=value` pair (attributes such as
 * Path or Expires are dropped), later values override earlier ones, and cookies
 * the server deletes (empty value, Max-Age<=0 or Expires in the past) are removed.
 */
export function mergeSetCookies(cookieHeader: string, setCookies: string[]): string {
  const jar = new Map<string, string>();
  for (const pair of cookieHeader.split(';')) {
    const i = pair.indexOf('=');
    if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
  }
  for (const setCookie of setCookies) {
    const [nameValue, ...attributes] = setCookie.split(';');
    const i = nameValue.indexOf('=');
    if (i <= 0) continue;
    const name = nameValue.slice(0, i).trim();
    const value = nameValue.slice(i + 1).trim();
    const expired = attributes.some((attribute) => {
      const [key, val = ''] = attribute.trim().split('=');
      if (key.toLowerCase() === 'max-age') return Number(val) <= 0;
      if (key.toLowerCase() === 'expires') return Date.parse(val) <= Date.now();
      return false;
    });
    if (!value || expired) jar.delete(name);
    else jar.set(name, value);
  }
  return [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
}

function hasAuthCookie(cookieHeader: string): boolean {
  return cookieHeader.split(';').some((pair) => pair.trim().startsWith(`${AUTH_COOKIE}=`));
}

export class RohlikAPI {
  private credentials: RohlikCredentials;
  private userId?: number;
  private addressId?: number;
  private sessionCookies: string = '';
  private sessionCreatedAt: number = 0;
  private sessionRestored: boolean = false;
  private readonly cache?: FileCache;
  private lastRequestTime: number = 0;
  private readonly minRequestInterval: number = 100; // Minimum 100ms between requests

  constructor(credentials: RohlikCredentials) {
    this.credentials = credentials;

    const cacheDir = process.env.ROHLIK_CACHE_DIR;
    if (cacheDir) {
      this.cache = new FileCache(cacheDir, credentials.username, BASE_URL);
    }
  }

  /**
   * Run an operation while logged in.
   *
   * Without ROHLIK_CACHE_DIR this logs in and out around every operation. With
   * it, the session is stored and reused, and there is no logout because that
   * would end the stored session.
   */
  private async withSession<T>(operation: () => Promise<T>): Promise<T> {
    const reused = this.cache ? await this.restoreSession() : false;
    if (!reused) await this.startSession();

    try {
      return await operation();
    } finally {
      if (this.canStoreSession()) {
        await this.cache!.writeSession({
          cookies: this.sessionCookies,
          userId: this.userId!,
          addressId: this.addressId!,
          createdAt: this.sessionCreatedAt
        });
      } else {
        await this.cache?.clearSession();
        // A failed logout must not replace the result of the operation
        await this.logout().catch((error) => console.error('Logout failed:', error));
      }
    }
  }

  private async restoreSession(): Promise<boolean> {
    const session = await this.cache?.readSession();
    if (!session || !hasAuthCookie(session.cookies)) return false;

    const age = Date.now() - session.createdAt;
    if (age < 0 || age > MAX_SESSION_AGE_MS) return false;

    this.sessionCookies = session.cookies;
    this.userId = session.userId;
    this.addressId = session.addressId;
    this.sessionCreatedAt = session.createdAt;
    this.sessionRestored = true;
    return true;
  }

  private async startSession(): Promise<void> {
    this.sessionRestored = false;
    this.sessionCookies = '';
    await this.login();
    this.sessionCreatedAt = Date.now();
  }

  // Without the auth cookie an expired session could not be detected later
  private canStoreSession(): boolean {
    return Boolean(this.cache && this.userId && this.addressId && hasAuthCookie(this.sessionCookies));
  }

  private async rateLimit(): Promise<void> {
    const now = Date.now();
    const timeSinceLastRequest = now - this.lastRequestTime;

    if (timeSinceLastRequest < this.minRequestInterval) {
      const delay = this.minRequestInterval - timeSinceLastRequest;
      await new Promise(resolve => setTimeout(resolve, delay));
    }

    this.lastRequestTime = Date.now();
  }

  private async makeRequest<T>(
    url: string,
    options: Partial<Parameters<typeof fetch>[1]> = {}
  ): Promise<RohlikAPIResponse<T>> {
    // Apply rate limiting to prevent HTTP 429 errors
    await this.rateLimit();

    const headers: Record<string, string> = {
      'Accept': 'application/json, text/plain, */*',
      'Accept-Language': getAcceptLanguage(),
      'Content-Type': 'application/json',
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36',
      'Referer': BASE_URL,
      'Origin': BASE_URL,
      'sec-ch-ua': '"Google Chrome";v="119", "Chromium";v="119", "Not?A_Brand";v="24"',
      'sec-ch-ua-mobile': '?0',
      'sec-ch-ua-platform': '"macOS"',
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
      'sec-fetch-site': 'same-origin',
      ...(this.sessionCookies && { Cookie: this.sessionCookies }),
      ...(options.headers as Record<string, string> || {})
    };

    const response = await fetch(`${BASE_URL}${url}`, {
      ...options,
      headers
    });

    // Store cookies for session management
    this.sessionCookies = mergeSetCookies(this.sessionCookies, response.headers.raw()['set-cookie'] ?? []);

    // The API treats an invalid session as an anonymous visitor and removes the
    // auth cookie instead of returning an error. Log in and repeat the request
    // once, so the caller never sees anonymous data.
    if (this.sessionRestored && (response.status === 401 || !hasAuthCookie(this.sessionCookies))) {
      await this.startSession();
      return this.makeRequest<T>(url, options);
    }

    if (response.status === 429) {
      throw new RohlikAPIError(
        'HTTP 429: The service is limiting requests. Wait a few minutes before trying again.',
        429
      );
    }

    if (!response.ok) {
      throw new RohlikAPIError(`HTTP ${response.status}: ${response.statusText}`, response.status);
    }

    return await response.json() as RohlikAPIResponse<T>;
  }

  async login(): Promise<void> {
    const loginData = {
      email: this.credentials.username,
      password: this.credentials.password,
      name: ''
    };

    const debug = process.env.ROHLIK_DEBUG === 'true';

    try {
      const response = await this.makeRequest<any>('/services/frontend-service/login', {
        method: 'POST',
        body: JSON.stringify(loginData)
      });

      if (debug) {
        console.error('[ROHLIK_DEBUG] Login response:', JSON.stringify(response, null, 2));
      }

      // Check for various error response formats
      // Accept both 200 (OK) and 202 (Accepted) as successful responses
      const isSuccess = response.status === 200 || response.status === 202 || response.status === undefined;

      if (!isSuccess) {
        if (response.status === 401 || response.status === 403) {
          throw new RohlikAPIError('Invalid credentials - please check your username and password', response.status);
        }

        // Try to extract error message from various possible locations
        const responseAny = response as any;
        const errorMessage =
          response.messages?.[0]?.content ||
          responseAny.message ||
          responseAny.error ||
          `Login failed with status ${response.status}`;

        if (debug) {
          console.error('[ROHLIK_DEBUG] Login failed:', errorMessage);
        }

        throw new RohlikAPIError(`Login failed: ${errorMessage}`, response.status);
      }

      // Verify we have user data
      if (!response.data?.user?.id) {
        if (debug) {
          console.error('[ROHLIK_DEBUG] No user ID in response. Full response:', JSON.stringify(response, null, 2));
        }
        throw new RohlikAPIError('Login succeeded but no user data received. Please check credentials and try again.');
      }

      this.userId = response.data.user.id;
      this.addressId = response.data?.address?.id;

      if (debug) {
        console.error(`[ROHLIK_DEBUG] Login successful. User ID: ${this.userId}, Address ID: ${this.addressId}`);
      }
    } catch (error) {
      if (error instanceof RohlikAPIError) {
        throw error;
      }

      // Log the full error for debugging
      if (debug) {
        console.error('[ROHLIK_DEBUG] Login error:', error);
      }

      // Handle network or other errors
      if (error instanceof Error) {
        throw new RohlikAPIError(`Login failed: ${error.message}`);
      }

      throw new RohlikAPIError('Login failed: Unknown error occurred');
    }
  }

  async logout(): Promise<void> {
    await this.makeRequest('/services/frontend-service/logout', {
      method: 'POST'
    });
    this.sessionCookies = '';
  }

  async searchProducts(
    productName: string,
    limit: number = 10,
    favouriteOnly: boolean = false
  ): Promise<SearchResult[]> {
    return this.withSession(async () => {
      const searchParams = new URLSearchParams({
        search: productName,
        offset: '0',
        limit: String(limit + 5),
        companyId: '1',
        filterData: JSON.stringify({ filters: [] }),
        canCorrect: 'true'
      });

      const response = await this.makeRequest<any>(`/services/frontend-service/search-metadata?${searchParams}`);
      
      let products = response.data?.productList || [];

      // Remove sponsored content
      products = products.filter((p: any) => 
        !p.badge?.some((badge: any) => badge.slug === 'promoted')
      );

      // Filter favourites if requested
      if (favouriteOnly) {
        products = products.filter((p: any) => p.favourite);
      }

      // Limit results
      products = products.slice(0, limit);

      return products.map((p: any) => {
        const activeSale = p.sales?.find((s: any) => s.active);
        const result: any = {
          id: p.productId,
          name: p.productName,
          price: `${p.price.full} ${p.price.currency}`,
          brand: p.brand,
          amount: p.textualAmount
        };
        if (activeSale) {
          result.salePrice = `${activeSale.price.full} ${activeSale.price.currency}`;
          result.originalPrice = `${activeSale.originalPrice.full} ${activeSale.originalPrice.currency}`;
          result.discountPercentage = activeSale.discountPercentage;
          result.saleType = activeSale.type;
        }
        return result;
      });
    });
  }

  async addToCart(products: Product[]): Promise<number[]> {
    return this.withSession(async () => {
      const addedProducts: number[] = [];

      for (const product of products) {
        try {
          const payload = {
            actionId: null,
            productId: product.product_id,
            quantity: product.quantity,
            recipeId: null,
            source: 'true:Shopping Lists'
          };

          await this.makeRequest('/services/frontend-service/v2/cart', {
            method: 'POST',
            body: JSON.stringify(payload)
          });

          addedProducts.push(product.product_id);
        } catch (error) {
          console.error(`Failed to add product ${product.product_id}:`, error);
        }
      }

      return addedProducts;
    });
  }

  async getCartContent(): Promise<CartContent> {
    return this.withSession(async () => {
      const response = await this.makeRequest<any>('/services/frontend-service/v2/cart');
      const data = response.data || {};

      return {
        total_price: data.totalPrice || 0,
        total_items: Object.keys(data.items || {}).length,
        can_make_order: data.submitConditionPassed || false,
        products: Object.entries(data.items || {}).map(([productId, productData]: [string, any]) => ({
          id: productId,
          cart_item_id: productData.orderFieldId || '',
          name: productData.productName || '',
          quantity: productData.quantity || 0,
          price: productData.price || 0,
          category_name: productData.primaryCategoryName || '',
          brand: productData.brand || ''
        }))
      };
    });
  }

  async removeFromCart(orderFieldId: string): Promise<boolean> {
    return this.withSession(async () => {
      try {
        await this.makeRequest(`/services/frontend-service/v2/cart?orderFieldId=${orderFieldId}`, {
          method: 'DELETE'
        });
        return true;
      } catch (error) {
        console.error(`Failed to remove item ${orderFieldId}:`, error);
        return false;
      }
    });
  }

  async getShoppingList(shoppingListId: string): Promise<{ name: string; products: any[] }> {
    return this.withSession(async () => {
      const response = await this.makeRequest<any>(`/api/v1/shopping-lists/id/${shoppingListId}`);
      // Handle both wrapped and direct responses
      const listData = response.data || response;
      return {
        name: listData?.name || 'Unknown List',
        products: listData?.products || []
      };
    });
  }

  async getAccountData(): Promise<AccountData> {
    return this.withSession(async () => {
      const result: AccountData = {};
      
      // Define endpoints similar to the Python implementation
      const endpoints = {
        delivery: '/services/frontend-service/first-delivery?reasonableDeliveryTime=true',
        next_order: '/api/v3/orders/upcoming',
        announcements: '/services/frontend-service/announcements/top',
        bags: '/api/v1/reusable-bags/user-info',
        timeslot: '/services/frontend-service/v1/timeslot-reservation',
        last_order: '/api/v3/orders/delivered?offset=0&limit=1',
        premium_profile: '/services/frontend-service/premium/profile',
        delivery_announcements: '/services/frontend-service/announcements/delivery',
        delivered_orders: '/api/v3/orders/delivered?offset=0&limit=50'
      };

      // Fetch data from all endpoints
      for (const [endpoint, path] of Object.entries(endpoints)) {
        try {
          const response = await this.makeRequest<any>(path);
          (result as any)[endpoint] = response.data || response;
        } catch (error) {
          console.error(`Error fetching ${endpoint}:`, error);
          (result as any)[endpoint] = null;
        }
      }

      // Handle next delivery slot endpoint (requires userId and addressId)
      if (this.userId && this.addressId) {
        try {
          const nextDeliveryPath = `/services/frontend-service/timeslots-api/0?userId=${this.userId}&addressId=${this.addressId}&reasonableDeliveryTime=true`;
          const response = await this.makeRequest<any>(nextDeliveryPath);
          result.next_delivery_slot = response.data || response;
        } catch (error) {
          console.error('Error fetching next_delivery_slot:', error);
          result.next_delivery_slot = null;
        }
      } else {
        result.next_delivery_slot = null;
      }

      // Get cart content (call internal method to avoid double login)
      try {
        const response = await this.makeRequest<any>('/services/frontend-service/v2/cart');
        const data = response.data || {};

        result.cart = {
          total_price: data.totalPrice || 0,
          total_items: Object.keys(data.items || {}).length,
          can_make_order: data.submitConditionPassed || false,
          products: Object.entries(data.items || {}).map(([productId, productData]: [string, any]) => ({
            id: productId,
            cart_item_id: productData.orderFieldId || '',
            name: productData.productName || '',
            quantity: productData.quantity || 0,
            price: productData.price || 0,
            category_name: productData.primaryCategoryName || '',
            brand: productData.brand || ''
          }))
        };
      } catch (error) {
        console.error('Error fetching cart:', error);
        result.cart = undefined;
      }

      return result;
    });
  }

  async getOrderHistory(limit: number = 50): Promise<any> {
    return this.withSession(async () => {
      const response = await this.makeRequest<any>(`/api/v3/orders/delivered?offset=0&limit=${limit}`);
      return response.data || response;
    });
  }

  async getDeliveryInfo(): Promise<any> {
    return this.withSession(async () => {
      const response = await this.makeRequest<any>('/services/frontend-service/first-delivery?reasonableDeliveryTime=true');
      return response.data || response;
    });
  }

  async getUpcomingOrders(): Promise<any> {
    return this.withSession(async () => {
      const response = await this.makeRequest<any>('/api/v3/orders/upcoming');
      return response.data || response;
    });
  }

  async getPremiumInfo(): Promise<any> {
    return this.withSession(async () => {
      const response = await this.makeRequest<any>('/services/frontend-service/premium/profile');
      return response.data || response;
    });
  }

  async getDeliverySlots(): Promise<any> {
    return this.withSession(async () => {
      if (this.userId && this.addressId) {
        const response = await this.makeRequest<any>(`/services/frontend-service/timeslots-api/0?userId=${this.userId}&addressId=${this.addressId}&reasonableDeliveryTime=true`);
        return response.data || response;
      } else {
        throw new RohlikAPIError('User ID or Address ID not available');
      }
    });
  }

  async getAnnouncements(): Promise<any> {
    return this.withSession(async () => {
      const response = await this.makeRequest<any>('/services/frontend-service/announcements/top');
      return response.data || response;
    });
  }

  async getReusableBagsInfo(): Promise<any> {
    return this.withSession(async () => {
      const response = await this.makeRequest<any>('/api/v1/reusable-bags/user-info');
      return response.data || response;
    });
  }

  async getSalesCategories(): Promise<{ id: number; name: string; slug: string }[]> {
    return this.withSession(async () => {
      // Get subcategory IDs
      const subResponse = await this.makeRequest<any>('/api/v1/categories/sales/subcategories');
      const subData = subResponse as any;
      const categoryIds: number[] = subData.categoryIds || [];

      if (categoryIds.length === 0) {
        return [];
      }

      // Get category names
      const params = new URLSearchParams();
      for (const id of categoryIds) {
        params.append('categories', String(id));
      }
      params.append('type', 'favorite-sales');

      const catResponse = await this.makeRequest<any>(`/api/v1/categories?${params}`);
      const categories = Array.isArray(catResponse) ? catResponse : [];

      return categories.map((c: any) => ({
        id: c.categoryId,
        name: c.name,
        slug: c.slug
      }));
    });
  }

  async getDiscountedProducts(
    saleType: string = 'sales',
    categoryId: number | null = null,
    page: number = 0,
    size: number = 14,
    sort: string = 'recommended'
  ): Promise<any[]> {
    return this.withSession(async () => {
      // Step 1: Get product IDs for the sales category
      const categoryPath = categoryId ? `/${categoryId}` : '';
      const listParams = new URLSearchParams({
        page: String(page),
        size: String(size),
        sort,
        filter: '',
        excludeProductIds: ''
      });

      const listResponse = await this.makeRequest<any>(
        `/api/v1/categories/${saleType}${categoryPath}/products?${listParams}`
      );

      const data = listResponse as any;
      const productIds: number[] = data.productIds || [];

      if (productIds.length === 0) {
        return [];
      }

      // Step 2: Get product card details
      const cardParams = new URLSearchParams();
      for (const id of productIds) {
        cardParams.append('products', String(id));
      }
      cardParams.append('categoryType', saleType);

      const cardResponse = await this.makeRequest<any>(
        `/api/v1/products/card?${cardParams}`
      );

      return Array.isArray(cardResponse) ? cardResponse : [];
    });
  }

  async getOrderDetail(orderId: string): Promise<any> {
    const cached = await this.cache?.readOrder(orderId);
    if (cached) return cached;

    const order = await this.withSession(async () => {
      const response = await this.makeRequest<any>(`/api/v3/orders/${orderId}`);
      return (response.data || response) as any;
    });

    // Only delivered orders are final
    if (order?.state === 'DELIVERED' && order.items?.length > 0) {
      await this.cache?.writeOrder(orderId, order);
    }
    return order;
  }

  /**
   * Get the category path of each product. Unknown products have an empty list.
   * The endpoint is public, so no login is needed.
   */
  async getProductCategories(productIds: Array<string | number>): Promise<Map<string, ProductCategory[]>> {
    const ids = [...new Set(productIds.map(String))];
    const known = await this.cache?.readCategories() ?? {};
    const missing = ids.filter((id) => !known[id]);
    const loaded: Record<string, ProductCategory[]> = {};

    for (let i = 0; i < missing.length; i += CATEGORY_BATCH_SIZE) {
      const batch = missing.slice(i, i + CATEGORY_BATCH_SIZE);
      const params = new URLSearchParams(batch.map((id) => ['products', id]));
      const response = await this.makeRequest<any>(`/api/v1/products/categories?${params}`) as any;
      if (!Array.isArray(response)) throw new RohlikAPIError('Unexpected response for product categories');

      for (const id of batch) loaded[id] = [];
      for (const product of response) {
        loaded[product.productId] = (product.categories ?? [])
          .map(({ id, name, level }: ProductCategory) => ({ id, name, level }));
      }
    }

    if (missing.length > 0) await this.cache?.addCategories(loaded);
    return new Map(ids.map((id) => [id, known[id] ?? loaded[id] ?? []]));
  }
}