import { test, expect } from "@playwright/test";
import { SwipeHelper } from "../../helpers/touchHelpers";

for (const animation of ["swipe", "fade", "flip"]) {
  test(`should animate the view but not the background, using animation ${animation}`, async ({ page }) => {
    const dashboardPath = `/animate-${animation}`;
    await page.goto(dashboardPath);
    await expect(page).toHaveURL(dashboardPath + "/0");

    const viewContainer = page.locator("[id='view']");
    const background = viewContainer.locator("> hui-view-background");
    const view = viewContainer.locator("> hui-view");
    await expect(background).toBeAttached();
    await expect(view).toBeAttached();

    // Record on every frame what is being animated
    const recording = await viewContainer.evaluateHandle((container) => {
      const recording = { container: false, background: false, view: false };
      const isAltered = (element: Element | null) => {
        if (element == null) { return false; }
        const style = getComputedStyle(element);
        return style.opacity != "1" || style.transform != "none";
      };
      const record = () => {
        recording.container ||= isAltered(container);
        recording.background ||= isAltered(container.querySelector(":scope > hui-view-background"));
        recording.view ||= isAltered(container.querySelector(":scope > hui-view"));
        requestAnimationFrame(record);
      };
      record();
      return recording;
    });

    // Go back to the first view too: Home Assistant caches the views, so a leftover of the
    // animation would show up there.
    for (const viewIndex of [1, 2, 0]) {
      await SwipeHelper.swipeLeft(viewContainer);
      await expect(page).toHaveURL(`${dashboardPath}/${viewIndex}`);
      await expect(view.getByText("Content...")).toBeVisible();
      await expect(view).toHaveCSS("opacity", "1");
      await expect(view).toHaveCSS("transform", "none");
    }

    expect(await recording.jsonValue()).toEqual({ container: false, background: false, view: true });
  });
}
