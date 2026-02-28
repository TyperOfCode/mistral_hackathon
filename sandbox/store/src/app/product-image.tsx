"use client";

import { useState } from "react";

export function ProductImage({
  src,
  alt,
  gradient,
}: {
  src: string;
  alt: string;
  gradient: string;
}) {
  const [failed, setFailed] = useState(false);

  return (
    <div className="relative aspect-square overflow-hidden">
      <div className={`absolute inset-0 bg-gradient-to-br ${gradient}`} />
      {!failed && (
        /* eslint-disable-next-line @next/next/no-img-element */
        <img
          src={src}
          alt={alt}
          className="relative h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
          onError={() => setFailed(true)}
        />
      )}
    </div>
  );
}
