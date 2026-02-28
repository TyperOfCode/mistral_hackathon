import fs from "fs";
import path from "path";
import { ProductImage } from "./product-image";

type Product = {
  id: string;
  name: string;
  price: number;
  image: string;
  description: string;
};

function getProducts(): Product[] {
  const filePath = path.join(process.cwd(), "products.json");
  const data = fs.readFileSync(filePath, "utf-8");
  return JSON.parse(data);
}

const gradients = [
  "from-blue-600 to-violet-600",
  "from-amber-500 to-orange-600",
  "from-emerald-500 to-teal-600",
  "from-rose-500 to-pink-600",
  "from-cyan-500 to-blue-600",
  "from-yellow-500 to-red-500",
  "from-indigo-500 to-purple-600",
  "from-lime-500 to-green-600",
];

export const dynamic = "force-dynamic";

export default function Home() {
  const products = getProducts();

  return (
    <div className="mx-auto max-w-6xl px-6 py-12">
      <header className="mb-12">
        <h1 className="text-4xl font-bold tracking-tight">Store</h1>
        <p className="mt-2 text-[var(--muted)]">
          {products.length} products available
        </p>
      </header>

      <div className="grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-3">
        {products.map((product, i) => (
          <div
            key={product.id}
            className="group overflow-hidden rounded-2xl bg-[var(--card)] transition-colors hover:bg-[var(--card-hover)]"
          >
            <ProductImage
              src={product.image}
              alt={product.name}
              gradient={gradients[i % gradients.length]}
            />
            <div className="p-5">
              <h2 className="text-lg font-semibold">{product.name}</h2>
              <p className="mt-1 text-sm text-[var(--muted)]">
                {product.description}
              </p>
              <p className="mt-3 text-xl font-bold">
                ${product.price.toFixed(2)}
              </p>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
