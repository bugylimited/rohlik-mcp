import { getDomain } from './locale.js';

export type MealType = 'breakfast' | 'lunch' | 'dinner' | 'snack' | 'baking' | 'drinks' | 'healthy';

const CZECH: Record<MealType, string[]> = {
  breakfast: [
    "Pekárna",
    "Mléko a mléčné nápoje",
    "Müsli a cereálie",
    "Džemy a pomazánky",
    "Ovoce",
    "Med",
    "Máslo a tuky",
    "Vejce"
  ],
  lunch: [
    "Maso a drůbež",
    "Zelenina",
    "Přílohy",
    "Těstoviny",
    "Rýže",
    "Omáčky a dresinky",
    "Polévky",
    "Luštěniny"
  ],
  dinner: [
    "Maso a drůbež",
    "Ryby a mořské plody",
    "Zelenina",
    "Přílohy",
    "Těstoviny",
    "Rýže",
    "Brambory",
    "Omáčky a dresinky"
  ],
  snack: [
    "Sladkosti",
    "Ovoce",
    "Ořechy a semínka",
    "Jogurty",
    "Sýry",
    "Chipsy a krekry",
    "Tyčinky"
  ],
  baking: [
    "Mouka a směsi",
    "Cukr a sladidla",
    "Pečení a vaření",
    "Čokoláda a kakao",
    "Ořechy a semínka",
    "Vejce",
    "Máslo a tuky",
    "Droždí a kypřidla"
  ],
  drinks: [
    "Nápoje",
    "Káva",
    "Čaj",
    "Mléko a mléčné nápoje",
    "Džusy a smoothies",
    "Minerální vody",
    "Pivo",
    "Víno"
  ],
  healthy: [
    "Bio produkty",
    "Zdravá výživa",
    "Bezlepkové",
    "Veganské",
    "Ovoce",
    "Zelenina",
    "Ořechy a semínka",
    "Luštěniny"
  ]
};

const GERMAN_MAIN_MEAL = [
  "Fleisch & Fisch",
  "Gemüse",
  "Kräuter",
  "Reis, Pasta & Getreide",
  "Konserven & Eingelegtes",
  "Ketchup, Senf, Saucen & Öl",
  "Kochhilfen, Gewürze & Salz",
  "Frische Pasta, Teige & Soßen",
  "Feinkost",
  "Schnelle Küche",
  "Fertiggerichte",
  "Ready to eat",
  "Pizza, Flammkuchen & Baguettes",
  "Kartoffelprodukte",
  "Gemüsemischungen",
  "Fisch",
  "Fleisch-, Fisch-, Wurst- & Ei-Alternativen"
];

// Names as used by knuspr.de, from any level of the category tree
const GERMAN: Record<MealType, string[]> = {
  breakfast: [
    "Brot",
    "Brötchen",
    "Haltbares Brot & Gebäck",
    "Glutenfreie Backwaren",
    "Bäckerei",
    "Müsli, Porridge & Cerealien",
    "Marmeladen, Honig & Aufstriche",
    "Milch, Molkerei & Butter",
    "Pflanzendrinks",
    "Joghurts",
    "Eier",
    "Käse",
    "Aufschnitt",
    "Obst",
    "Kaffee, Kakao & Tee",
    "Kaffee",
    "Tee",
    "Kakao"
  ],
  lunch: GERMAN_MAIN_MEAL,
  dinner: [...GERMAN_MAIN_MEAL, "Brot", "Käse", "Aufschnitt"],
  snack: [
    "Süßes & Salziges",
    "Herzhafte Snacks",
    "Süße Snacks & Donuts",
    "Kuchen & Konditorei",
    "Obst",
    "Joghurts",
    "Gekühlte Desserts",
    "Eis"
  ],
  baking: ["Backen & Dessert", "Eier", "Milch, Molkerei & Butter", "Trockenobst", "Kakao"],
  drinks: ["Getränke", "Gekühlte Getränke", "Pflanzendrinks", "Kaffee, Kakao & Tee"],
  healthy: ["Bewusste Ernährung", "Plant Based", "Obst & Gemüse", "Müsli, Porridge & Cerealien"]
};

const normalize = (name: string) => name.trim().toLowerCase();

// German names must match exactly: "Obst" must not match "Obst & Gemüse"
function matchesGerman(names: string[], relevant: string[]): boolean {
  return names.some((name) => relevant.some((category) => normalize(category) === normalize(name)));
}

function matchesCzech(names: string[], relevant: string[]): boolean {
  return names.map(normalize).filter(Boolean).some((name) =>
    relevant.map(normalize).some((category) => name.includes(category) || category.includes(name)));
}

/** Categories and matching rule for the configured region, or undefined if it has no mapping */
export function getMealCategories(mealType: MealType) {
  switch (getDomain()) {
    case 'knuspr.de':
    case 'gurkerl.at':
      return { categories: GERMAN[mealType], matches: matchesGerman };
    case 'kifli.hu':
    case 'sezamo.ro':
      return undefined;
    default:
      return { categories: CZECH[mealType], matches: matchesCzech };
  }
}
