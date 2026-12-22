// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AnswerProductsContext, openingProduct } from "./answerProducts";
import { StreamedAnswer } from "./StreamedAnswer";

afterEach(cleanup);

const products = [
  { title: "Logitech Zone 900 On-Ear Wireless Bluetooth Headset", image: "/zone.jpg" },
  { title: "ViewSonic VG2756-4K 27 Inch IPS 4K Docking Monitor", image: "/viewsonic.jpg" },
  { title: "Steelcase Gesture Office Chair, Licorice", image: "/gesture.jpg" },
];

describe("openingProduct", () => {
  it.each([
    ["Logitech Zone 900's listing describes an on-ear headset", "/zone.jpg"],
    ["The ViewSonic VG2756-4K supplies the 27-inch 4K screen", "/viewsonic.jpg"],
    ["Steelcase Gesture Office Chair's listing describes lumbar support", "/gesture.jpg"],
  ])("finds the product %s opens on", (text, image) => {
    expect(openingProduct(text, products)?.image).toBe(image);
  });

  it.each([
    "The sources do not say how the Logitech Zone 900 works with the chair.",
    "Logitech makes several headsets.",
    "",
  ])("gives no photo to a paragraph that opens on none: %s", (text) => {
    expect(openingProduct(text, products)).toBeNull();
  });

  it("gives no photo when two products fit equally well", () => {
    const dells = [
      { title: "Dell UltraSharp U2720Q 27 Inch", image: "/a.jpg" },
      { title: "Dell UltraSharp U2723QE 27 Inch", image: "/b.jpg" },
    ];
    expect(openingProduct("Dell UltraSharp monitors differ in contrast.", dells)).toBeNull();
    expect(openingProduct("Dell UltraSharp U2723QE lists a KVM.", dells)?.image).toBe("/b.jpg");
  });
});

it("adds the photos beside the prose and changes none of its words", () => {
  const text = "**Logitech Zone 900**'s listing states 14 hours [1].\n\nThe sources do not say how these work together.";
  const answer = <StreamedAnswer text={text} chunks={[0, 12]} citations={[]} answerId="a" />;
  const plain = render(answer).container.textContent;
  cleanup();
  const { container } = render(
    <AnswerProductsContext.Provider value={products}>{answer}</AnswerProductsContext.Provider>,
  );
  expect(container.textContent).toBe(plain);
  expect([...container.querySelectorAll("img")].map((image) => image.getAttribute("src"))).toEqual(["/zone.jpg"]);
});
