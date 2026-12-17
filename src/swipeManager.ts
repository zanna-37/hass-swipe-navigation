import type { Config } from "./config";
import { ConfigManager } from "./configManager";
import { Logger } from "./logger";
import { LOG_TAG } from "./loggerUtils";
import { PageObjectManager } from "./pageObjectManager";
import {
  plainSelectors,
  scrollDependentSelectors,
  allScopedSelectors,
  scopedExceptions,
  anyExceptionSelector,
} from "./swipeExceptions";

// Cap on how many classes reach the logs, so that a single debug line stays
// readable when an element stacks a long list of them.
const MAX_LOGGED_CLASSES = 4;

// How long to wait for Home Assistant to replace the view before giving up on the animation.
const VIEW_SWAP_TIMEOUT_MS = 2000;

class SwipeManager {
  static #xDown: number | null;
  static #yDown: number | null;
  static #xDiff: number | null;
  static #yDiff: number | null;

  // Per-axis blocks from scroll-dependent exceptions. A non-null log marks
  // that axis as blocked; it is decided at pointer start from overflow, and
  // emitted at pointer end if the user's swipe direction matches the axis.
  static #blockedHorizontalLog: string | null = null;
  static #blockedVerticalLog: string | null = null;

  static #pointerEventsAbortController: AbortController | null = null;

  // Stops the running view animation and removes everything it changed.
  static #cancelAnimation: (() => void) | null = null;

  static init() {
    this.#pointerEventsAbortController?.abort();
    this.#pointerEventsAbortController = new AbortController();

    const haAppLayoutDomNode = PageObjectManager.haAppLayout.getDomNode();
    if (haAppLayoutDomNode != null) {
      Logger.logd(LOG_TAG, "Initializing SwipeManger...");

      // Every listener runs in the capture phase, so that a descendant that stops the propagation
      // of a pointer event can't hide part of a gesture. Home Assistant itself does so: an
      // entities row that holds a control stops `touchend` at its slot. The swipe exceptions are
      // therefore the only way to keep an element out of the navigation.

      haAppLayoutDomNode.addEventListener(
        "touchstart",
        (event) => { this.#handlePointerStart(event); },
        { signal: this.#pointerEventsAbortController.signal, passive: true, capture: true }
      );
      haAppLayoutDomNode.addEventListener(
        "touchmove",
        (event) => { this.#handlePointerMove(event); },
        { signal: this.#pointerEventsAbortController.signal, passive: false, capture: true }
      );
      haAppLayoutDomNode.addEventListener(
        "touchend",
        () => { this.#handlePointerEnd(); },
        { signal: this.#pointerEventsAbortController.signal, passive: true, capture: true }
      );
      haAppLayoutDomNode.addEventListener(
        "touchcancel",
        () => { this.#handlePointerCancel(); },
        { signal: this.#pointerEventsAbortController.signal, passive: true, capture: true }
      );
      haAppLayoutDomNode.addEventListener(
        "mousedown",
        (event) => { this.#handlePointerStart(event); },
        { signal: this.#pointerEventsAbortController.signal, passive: true, capture: true }
      );
      if (ConfigManager.getCurrentConfig().getEnableMouseSwipe()) {
        haAppLayoutDomNode.addEventListener(
          "mousemove",
          (event) => { this.#handlePointerMove(event); },
          { signal: this.#pointerEventsAbortController.signal, passive: false, capture: true }
        );
        haAppLayoutDomNode.addEventListener(
          "mouseup",
          () => { this.#handlePointerEnd(); },
          { signal: this.#pointerEventsAbortController.signal, passive: true, capture: true }
        );
      }
    }
  }

  static #areBothAxesBlocked() {
    return this.#blockedHorizontalLog != null && this.#blockedVerticalLog != null;
  }

  /**
   * Renders an element the way the exception list is written — node name, id and
   * classes concatenated into a CSS selector — so that a log line can be matched
   * against the entries of swipeExceptions.ts.
   *
   * At most MAX_LOGGED_CLASSES classes are listed; the rest are only counted.
   */
  static #describeElement(element: Element) {
    const nodeName = element.nodeName.toLowerCase();
    const id = element.id ? `#${element.id}` : "";

    // classList, not className: on SVG elements the latter is an
    // SVGAnimatedString rather than a string.
    const classes = Array.from(element.classList);
    const listedClasses = classes.slice(0, MAX_LOGGED_CLASSES).map((c) => `.${c}`).join("");
    const omittedClasses = classes.length - MAX_LOGGED_CLASSES;
    const omittedSuffix = omittedClasses > 0 ? ` (+${omittedClasses} more)` : "";

    return `${nodeName}${id}${listedClasses}${omittedSuffix}`;
  }

  static #applyScrollDependentBlock(
    element: Element,
    interactionType: string,
    scopeSuffix: string = "",
  ) {
    const description = this.#describeElement(element);
    if (this.#blockedHorizontalLog == null && element.scrollWidth > element.clientWidth) {
      this.#blockedHorizontalLog = `Ignoring ${interactionType} on horizontally scrollable "${description}"${scopeSuffix}.`;
    }
    if (this.#blockedVerticalLog == null && element.scrollHeight > element.clientHeight) {
      this.#blockedVerticalLog = `Ignoring ${interactionType} on vertically scrollable "${description}"${scopeSuffix}.`;
    }
  }

  static #resetGestureState() {
    this.#xDown = this.#yDown = this.#xDiff = this.#yDiff = null;
    this.#blockedHorizontalLog = this.#blockedVerticalLog = null;
  }

  static #handlePointerCancel() {
    Logger.logd(LOG_TAG, "Ignoring touch: cancelled by the browser.");
    this.#resetGestureState();
  }

  static #handlePointerStart(event: TouchEvent | MouseEvent) {
    // The previous gesture may never have reached #handlePointerEnd: a mouse button can be
    // released outside of the listening element. Start from a clean slate so that its leftover
    // coordinates can't turn this gesture into a spurious navigation.
    this.#resetGestureState();

    let interactionType;
    if (window.TouchEvent != null && event instanceof TouchEvent) {
      interactionType = "touch";
    } else if (event instanceof MouseEvent) {
      interactionType = "click";
    } else {
      const eventCheck/*: never*/ = event; // Firefox doesn't always set TouchEvent type
      throw new Error(`Unhandled case: ${eventCheck}`);
    }

    if (ConfigManager.getCurrentConfig().getEnable() == false) {
      Logger.logd(LOG_TAG, `Ignoring ${interactionType}: Swipe navigation is disabled in the config.`);
      return; // Ignore swipe: Swipe is disabled in the config
    }

    if (ConfigManager.getCurrentConfig().getEnableOnSubviews() == false) {
      const views = ConfigManager.getViews();
      const activeTabIndex = ConfigManager.getCurrentViewIndex();

      if (views != null && activeTabIndex != null && views[activeTabIndex].subview) {
        Logger.logd(LOG_TAG, `Ignoring ${interactionType}: Swipe navigation on subviews is disabled in the config.`);
        return; // Ignore swipe: Swipe on subviews is disabled in the config
      }
    }

    if (window.TouchEvent != null && event instanceof TouchEvent && event.touches.length > 1) {
      Logger.logd(LOG_TAG, `Ignoring ${interactionType}: multiple touchpoints detected.`);
      return; // Ignore swipe: Multitouch detected
    } else if (event instanceof MouseEvent && !ConfigManager.getCurrentConfig().getEnableMouseSwipe()) {
      Logger.logd(LOG_TAG, `Ignoring ${interactionType}: swiping via mouse is disabled.`);
      return;
    }

    const edgeMargin = ConfigManager.getCurrentConfig().getEdgeMargin();
    if (edgeMargin > 0) {
      let startX: number | null = null;
      if (window.TouchEvent != null && event instanceof TouchEvent) {
        startX = event.touches[0].clientX;
      } else if (event instanceof MouseEvent) {
        startX = event.clientX;
      }
      if (startX != null && (startX < edgeMargin || startX > window.innerWidth - edgeMargin)) {
        Logger.logd(LOG_TAG, `Ignoring ${interactionType}: started within ${edgeMargin}px of the screen edge.`);
        return; // Ignore swipe: leave edge gestures (e.g. opening the sidebar) to the browser and Home Assistant
      }
    }

    const path = event.composedPath();
    if (typeof path == "object") {
      for (const element of path) {
        if (!(element instanceof Element)) continue;
        if (element.nodeName == "HUI-VIEW") {
          // hui-view is the root element of the Home Assistant dashboard, so we can stop here.
          break;
        }

        // Fast early-out: if the element doesn't match any exception selector,
        // skip the per-bucket checks entirely.
        if (!anyExceptionSelector || !element.matches(anyExceptionSelector)) continue;

        if (plainSelectors && element.matches(plainSelectors)) {
          Logger.logd(LOG_TAG, `Ignoring ${interactionType} on "${this.#describeElement(element)}".`);
          return; // Ignore swipe
        }

        if (!this.#areBothAxesBlocked() && scrollDependentSelectors && element.matches(scrollDependentSelectors)) {
          this.#applyScrollDependentBlock(element, interactionType);
        }

        if (allScopedSelectors && element.matches(allScopedSelectors)) {
          const root = element.getRootNode();
          if (root instanceof ShadowRoot) {
            for (const scoped of scopedExceptions) {
              if (!root.host.matches(scoped.host)) continue;
              if (!element.matches(scoped.selector)) continue;

              if (scoped.scrollDependent) {
                if (this.#areBothAxesBlocked()) continue;
                this.#applyScrollDependentBlock(element, interactionType, ` scoped to "${scoped.host}"`);
              } else {
                Logger.logd(LOG_TAG, `Ignoring ${interactionType} on "${this.#describeElement(element)}", matching scoped exception "${scoped.host} >> ${scoped.selector}".`);
                return; // Ignore swipe (scoped exception)
              }
            }
          }
        }
      }
    }

    if (window.TouchEvent != null && event instanceof TouchEvent) {
      this.#xDown = event.touches[0].clientX;
      this.#yDown = event.touches[0].clientY;
    } else if (event instanceof MouseEvent) {
      this.#xDown = event.clientX;
      this.#yDown = event.clientY;
    } else {
      const eventCheck/*: never*/ = event; // Firefox doesn't always set TouchEvent type
      throw new Error(`Unhandled case: ${eventCheck}`);
    }
  }

  static #handlePointerMove(event: TouchEvent | MouseEvent) {
    if (this.#xDown != null && this.#yDown != null) {
      if (window.TouchEvent != null && event instanceof TouchEvent) {
        this.#xDiff = this.#xDown - event.touches[0].clientX;
        this.#yDiff = this.#yDown - event.touches[0].clientY;
      } else if (event instanceof MouseEvent) {
        this.#xDiff = this.#xDown - event.clientX;
        this.#yDiff = this.#yDown - event.clientY;
      } else {
        const eventCheck/*: never*/ = event; // Firefox doesn't always set TouchEvent type
        throw new Error(`Unhandled case: ${eventCheck}`);
      }

      if (
        Math.abs(this.#xDiff) > Math.abs(this.#yDiff)
        && this.#blockedHorizontalLog == null // --> not blocked
        && ConfigManager.getCurrentConfig().getPreventDefault()
      ) {
        event.preventDefault();
      }
    }
  }

  static #handlePointerEnd() {
    if (this.#xDiff != null && this.#yDiff != null) {
      const isVerticalMovement = Math.abs(this.#xDiff) < Math.abs(this.#yDiff);
      const isHorizontalMovement = !isVerticalMovement;

      const swipeMagnitude = Math.abs(isVerticalMovement ? this.#yDiff : this.#xDiff);
      const screenSize = isVerticalMovement ? screen.height : screen.width;
      const isShortSwipe = swipeMagnitude < screenSize * ConfigManager.getCurrentConfig().getSwipeAmount();

      const blockedVerticalLog = this.#blockedVerticalLog;
      const blockedHorizontalLog = this.#blockedHorizontalLog;
      const blockVertical = blockedVerticalLog != null;
      const blockHorizontal = blockedHorizontalLog != null;

      if (isShortSwipe) {
        Logger.logd(LOG_TAG, "Swipe ignored, too short.");

      } else if (isVerticalMovement) {
        if (blockVertical) {
          Logger.logd(LOG_TAG, blockedVerticalLog);
        } else {
          Logger.logd(LOG_TAG, "Swipe ignored, vertical movement.");
        }

      } else if (isHorizontalMovement) {
        if (blockHorizontal) {
          Logger.logd(LOG_TAG, blockedHorizontalLog);
        } else {
          const directionLeft = this.#xDiff < 0;

          Logger.logi(LOG_TAG, "Swipe detected, changing tab to the " + (directionLeft ? "left" : "right") + ".");

          const rtl = PageObjectManager.ha.getDomNode()?.style.direction == "rtl";
          const nextViewName = this.#getNextViewName(rtl ? !directionLeft : directionLeft);
          if (nextViewName != null) {
            this.animatedNavigateTo(nextViewName, directionLeft);
          }
        }

      } else {
        // TypeScript will error at compile-time if a case is missing
        const exhaustiveCheck: never = isVerticalMovement;
        throw new Error(`Unhandled case: ${exhaustiveCheck}`);
      }
    }
    this.#resetGestureState();
  }

  static #getNextViewName(directionLeft: boolean): string | null {
    const views = ConfigManager.getViews();
    const activeTabIndex = ConfigManager.getCurrentViewIndex();

    if (views == null || activeTabIndex == null) {
      Logger.loge(LOG_TAG, "Can't determine the active tab.");
      return null;
    }

    let nextTabIndex = activeTabIndex;
    let stopReason = null;

    const incrementStep = directionLeft ? -1 : 1;

    while (true) {
      nextTabIndex += incrementStep;

      if (nextTabIndex == -1 || nextTabIndex == views.length) {
        if (ConfigManager.getCurrentConfig().getWrap()) {
          nextTabIndex = (nextTabIndex + views.length) % views.length;
        } else {
          nextTabIndex = -1;
          stopReason = "Edge has been reached and wrap is disabled.";
          break;
        }
      }

      if (nextTabIndex == activeTabIndex) {
        // A complete cycle has been done. Stop to avoid infinite loop.
        nextTabIndex = -1;
        stopReason = "Error, no viable tabs found for swiping.";
        break;
      }

      if (ConfigManager.getCurrentConfig().getSkipTabs().includes(nextTabIndex)) {
        continue;
      }
      if (ConfigManager.getCurrentConfig().getSkipHidden() && ConfigManager.isViewHidden(views, nextTabIndex)) {
        continue;
      }
      if (ConfigManager.getCurrentConfig().getSkipSubviews() && views[nextTabIndex].subview == true) {
        continue;
      }

      break;
    }

    if (stopReason != null) {
      Logger.logw(LOG_TAG, stopReason);
      return null;
    } else {
      const nextPath = views[nextTabIndex].path;
      const isPathEmpty = nextPath == null || nextPath.trim() == "";
      return isPathEmpty ? String(nextTabIndex) : nextPath;
    }
  }

  /**
   * Returns the keyframe of a fully hidden view, or null if the animation is disabled.
   *
   * @param side the side of the screen the view is hidden on. Only relevant for `swipe`.
   */
  static #getHiddenKeyframe(animate: ReturnType<Config["getAnimate"]>, side: "left" | "right"): Keyframe | null {
    switch (animate) {
      case "none":
        return null;
      case "swipe":
        return { opacity: 0, transform: `translate(${side == "left" ? "-" : ""}${screen.width / 2}px, 0)` };
      case "fade":
        return { opacity: 0, transform: "none" };
      case "flip":
        return { opacity: 0.25, transform: "rotatey(90deg)" };
      default: {
        const exhaustiveCheck: never = animate;
        throw new Error(`Unhandled case: ${exhaustiveCheck}`);
      }
    }
  }

  private static animatedNavigateTo(viewName: string, directionLeft: boolean) {
    const viewContainer = PageObjectManager.haAppLayoutView.getDomNode();

    if (viewContainer == null) {
      Logger.loge(LOG_TAG, "view is null when attempting to change tab.");
      return;
    }

    // A swipe during an animation replaces it
    this.#cancelAnimation?.();

    const animate = ConfigManager.getCurrentConfig().getAnimate();
    const hiddenOut = this.#getHiddenKeyframe(animate, directionLeft ? "right" : "left");
    const hiddenIn = this.#getHiddenKeyframe(animate, directionLeft ? "left" : "right");
    // Animate the view and not its container: the container also holds the dashboard background,
    // which has to stay still. Home Assistant always keeps the view as the last child.
    const oldView = viewContainer.lastElementChild;

    if (hiddenOut == null || hiddenIn == null || oldView == null || oldView.matches("hui-view-background")) {
      this.navigateTo(viewName);
      return;
    }

    const duration = ConfigManager.getCurrentConfig().getAnimateDuration();
    const visible: Keyframe = { opacity: 1, transform: "none" };
    const haAppLayoutDomNode = animate == "swipe" ? PageObjectManager.haAppLayout.getDomNode() : null;

    let inAnimation: Animation | null = null;
    let viewSwapTimeout: number | undefined;

    // `fill` keeps the old view hidden until Home Assistant replaces it
    const outAnimation = oldView.animate([visible, hiddenOut], { duration, easing: "ease-in", fill: "forwards" });

    const viewSwapObserver = new MutationObserver(() => {
      const newView = viewContainer.lastElementChild;
      if (newView == null || newView == oldView || newView.matches("hui-view-background")) { return; }

      viewSwapObserver.disconnect();
      window.clearTimeout(viewSwapTimeout);
      // Home Assistant caches the views, so the old one must not stay hidden
      outAnimation.cancel();

      inAnimation = newView.animate([hiddenIn, visible], { duration, easing: "ease-out" });
      inAnimation.onfinish = cleanUp;
    });

    const cleanUp = () => {
      viewSwapObserver.disconnect();
      window.clearTimeout(viewSwapTimeout);
      outAnimation.onfinish = null;
      outAnimation.cancel();
      inAnimation?.cancel();
      if (haAppLayoutDomNode != null) {
        haAppLayoutDomNode.style.overflow = "";
      }
      this.#cancelAnimation = null;
    };
    this.#cancelAnimation = cleanUp;

    if (haAppLayoutDomNode != null) {
      haAppLayoutDomNode.style.overflow = "hidden";
    }

    outAnimation.onfinish = () => {
      // Home Assistant replaces the view asynchronously
      viewSwapObserver.observe(viewContainer, { childList: true });
      // Show the old view again if it never gets replaced
      viewSwapTimeout = window.setTimeout(cleanUp, VIEW_SWAP_TIMEOUT_MS);
      this.navigateTo(viewName);
    };
  }

  private static navigateTo(viewName: string) {
    const queryString = window.location.search;
    const hashFragment = window.location.hash;
    const panelName = ConfigManager.getPanel();

    const targetUrl = "/" + panelName + "/" + viewName + queryString + hashFragment;

    if (window.location.pathname + window.location.search + window.location.hash !== targetUrl) {
      window.history.pushState(null, "", targetUrl);
      window.dispatchEvent(new CustomEvent("location-changed"));
    }
  }
}

export { SwipeManager };
