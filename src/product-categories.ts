export interface ProductCategory {
  id: number;
  name: string;
  level: number;
}

/** The mid-level category, which is the most useful one for grouping */
export function getMainCategory(categories: ProductCategory[]): ProductCategory | undefined {
  return categories.find((category) => category.level === 1) ?? categories[0];
}
