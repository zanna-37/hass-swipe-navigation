import { test, expect } from "@playwright/test";
import { SwipeHelper } from "../../helpers/touchHelpers";

test("should ignore swipes on custom exceptions", async ({ page }) => {
  const consoleLogs: string[] = [];
  page.on("console", (message) => {
    consoleLogs.push(message.text());
  });

  const dashboardPath = "/exceptions";
  await page.goto(dashboardPath);
  await expect(page).toHaveURL(dashboardPath + "/0");

  const mdCard = page.locator("hui-markdown-card");
  const buttonCard = page.locator("hui-button-card");

  // Around the exception: navigates.
  await SwipeHelper.swipeLeft(mdCard);
  await expect(page).toHaveURL(dashboardPath + "/1");
  await SwipeHelper.swipeRight(mdCard);
  await expect(page).toHaveURL(dashboardPath + "/0");

  // On the exception: ignored.
  await SwipeHelper.swipeLeft(buttonCard);
  await page.waitForTimeout(500);
  await expect(page).toHaveURL(dashboardPath + "/0");
  await SwipeHelper.swipeRight(buttonCard);
  await page.waitForTimeout(500);
  await expect(page).toHaveURL(dashboardPath + "/0");

  // On an element inside the exception: ignored.
  await SwipeHelper.swipeLeft(buttonCard.locator("ha-card"));
  await page.waitForTimeout(500);
  await expect(page).toHaveURL(dashboardPath + "/0");

  const blockedRegexp = /.*Ignoring touch on "[^"]*", matching custom exception "hui-button-card"\..*/;
  expect(consoleLogs.filter((log) => blockedRegexp.test(log)).length).toBe(3);

  // The invalid selector is reported and doesn't affect the valid one.
  const invalidRegexp = /.*Skipping invalid CSS selector in the "exceptions" option: "##invalid"\..*/;
  expect(consoleLogs.some((log) => invalidRegexp.test(log))).toBe(true);
});
