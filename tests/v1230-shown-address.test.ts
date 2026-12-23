import { domainToUnicode } from "node:url";
import { describe, expect, it } from "vitest";
import { shownAddress } from "@/src/modules/pm-room/ui";

describe("an address on the screen", () => {
  it.each([
    ["https://shop.ru", "shop.ru"], ["https://shop.ru/a/", "shop.ru/a/"], ["http://shop.ru:8080/a?b=1#c", "shop.ru:8080/a?b=1#c"],
    ["https://shop.ru/%D1%86%D0%B2%D0%B5%D1%82%D1%8B", "shop.ru/цветы"], ["https://shop.ru/100%", "shop.ru/100%"],
    // Nothing invisible, and no foreign name that only looks like a known one.
    ["https://shop.ru/a%E2%80%AEb%20c", "shop.ru/a%E2%80%AEb%20c"], ["https://xn--80ak6aa92e.com/", "xn--80ak6aa92e.com"],
  ])("%s is %s", (url, shown) => {
    expect(shownAddress(url)).toBe(shown);
  });

  it.each(["открытки.рф", "бот-для-заказов.рф", "магазин.открытки24.рф", "ёлка.бел", "a1.рф"])("%s is readable again", (name) => {
    const { hostname, href } = new URL("https://" + name);
    expect(hostname).toMatch(/xn--/);
    expect(shownAddress(href)).toBe(domainToUnicode(hostname));
    expect(shownAddress(href)).toBe(name);
  });
});
