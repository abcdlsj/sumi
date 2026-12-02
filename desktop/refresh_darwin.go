//go:build darwin

package main

/*
#cgo CFLAGS: -x objective-c
#cgo LDFLAGS: -framework Cocoa -framework WebKit

#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#import <objc/message.h>
#import <objc/runtime.h>
#include <stdlib.h>

static WKWebView *sumiFindWebViewInView(NSView *view) {
	if (!view) {
		return nil;
	}
	if ([view isKindOfClass:[WKWebView class]]) {
		return (WKWebView *)view;
	}
	for (NSView *sub in [view subviews]) {
		WKWebView *found = sumiFindWebViewInView(sub);
		if (found) {
			return found;
		}
	}
	return nil;
}

static WKWebView *sumiFindWebView(NSWindow *window) {
	if (!window) {
		return nil;
	}
	SEL webViewSel = NSSelectorFromString(@"webView");
	if ([window respondsToSelector:webViewSel]) {
		id candidate = ((id (*)(id, SEL))objc_msgSend)(window, webViewSel);
		if ([candidate isKindOfClass:[WKWebView class]]) {
			return (WKWebView *)candidate;
		}
	}
	return sumiFindWebViewInView([window contentView]);
}

// Disables WebKit's default 60fps cap on ProMotion displays so scrolling and animations
// run at native 120Hz. Uses runtime selector checks so missing SPI on future macOS versions
// degrades cleanly to a no-op.
static int sumiDisable60FPSCapOnPreferences(WKPreferences *prefs) {
	if (!prefs) {
		return 0;
	}
	NSString *targetKey = @"PreferPageRenderingUpdatesNear60FPSEnabled";
	SEL keySel = NSSelectorFromString(@"key");

	struct {
		NSString *listSelName;
		NSString *setSelName;
	} variants[2] = {
		{ @"_features", @"_setEnabled:forFeature:" },
		{ @"_experimentalFeatures", @"_setEnabled:forExperimentalFeature:" },
	};

	Class prefsClass = [WKPreferences class];
	for (int i = 0; i < 2; i++) {
		SEL listSel = NSSelectorFromString(variants[i].listSelName);
		SEL setSel = NSSelectorFromString(variants[i].setSelName);
		if (![prefsClass respondsToSelector:listSel] || ![prefs respondsToSelector:setSel]) {
			continue;
		}
		NSArray *features = ((id (*)(id, SEL))objc_msgSend)(prefsClass, listSel);
		if (![features isKindOfClass:[NSArray class]]) {
			continue;
		}
		for (id feature in features) {
			if (![feature respondsToSelector:keySel]) {
				continue;
			}
			id key = ((id (*)(id, SEL))objc_msgSend)(feature, keySel);
			if ([key isKindOfClass:[NSString class]] && [(NSString *)key isEqualToString:targetKey]) {
				((void (*)(id, SEL, BOOL, id))objc_msgSend)(prefs, setSel, NO, feature);
				return 1;
			}
		}
	}
	return 0;
}

// Disables macOS WKWebView rubber-banding/bounce and browser swipe/zoom gestures so
// pulling past viewport bounds never exposes a blank under-page background.
static int sumiDisableWebViewOverscroll(WKWebView *webView) {
	if (!webView) {
		return 0;
	}
	webView.allowsBackForwardNavigationGestures = NO;
	webView.allowsMagnification = NO;

	int applied = 0;
	NSString *selectors[3] = {
		@"_setRubberBandingEnabled:",
		@"_setAlwaysBounceVertical:",
		@"_setAlwaysBounceHorizontal:",
	};
	for (int i = 0; i < 3; i++) {
		SEL sel = NSSelectorFromString(selectors[i]);
		if ([webView respondsToSelector:sel]) {
			((void (*)(id, SEL, BOOL))objc_msgSend)(webView, sel, NO);
			applied++;
		}
	}
	return applied;
}

static int sumiReadBoolSelector(id obj, NSString *selName) {
	if (!obj) {
		return -1;
	}
	SEL sel = NSSelectorFromString(selName);
	if (![obj respondsToSelector:sel]) {
		return -1;
	}
	return ((BOOL (*)(id, SEL))objc_msgSend)(obj, sel) ? 1 : 0;
}

static const CGFloat sumiHeaderHeight = 52.0;
static const CGFloat sumiTrafficLightLeft = 16.0;

// Places the native traffic-light strip vertically centered inside Sumi's 52px header
// without attaching an NSToolbar (which inflates window corner radius on macOS 26).
static int sumiAlignTrafficLights(NSWindow *window, CGFloat headerHeight, CGFloat leftInset) {
	if (!window) {
		return 0;
	}
	if (([window styleMask] & NSWindowStyleMaskFullScreen) != 0) {
		return 0;
	}
	NSButton *closeBtn = [window standardWindowButton:NSWindowCloseButton];
	NSButton *miniBtn = [window standardWindowButton:NSWindowMiniaturizeButton];
	NSButton *zoomBtn = [window standardWindowButton:NSWindowZoomButton];
	if (!closeBtn || !miniBtn || !zoomBtn) {
		return 0;
	}
	NSView *titlebarView = [closeBtn superview];
	NSView *container = [titlebarView superview];
	NSView *themeFrame = [container superview];
	if (!titlebarView || !container || !themeFrame) {
		return 0;
	}

	NSRect cFrame = [container frame];
	NSRect tfBounds = [themeFrame bounds];
	NSRect closeFrame = [closeBtn frame];
	if (cFrame.size.height <= 0 || closeFrame.size.height <= 0) {
		return 0;
	}

	// Expand the titlebar container to match Sumi's 52px header while keeping its top edge
	// strictly flush with the window top so _NSTitlebarDecorationView never draws a second
	// offset border line. NSTitlebarView autoresizing keeps hover tracking intact.
	CGFloat targetH = headerHeight;
	CGFloat targetOriginY = tfBounds.size.height - targetH;
	if (fabs(cFrame.origin.y - targetOriginY) > 0.5 || fabs(cFrame.size.height - targetH) > 0.5) {
		cFrame.origin.y = targetOriginY;
		cFrame.size.height = targetH;
		[container setFrame:cFrame];
	}

	NSRect tbBounds = [titlebarView bounds];
	CGFloat topInset = floor((headerHeight - closeFrame.size.height) / 2.0 + 0.5);
	CGFloat targetY = round(tbBounds.size.height - topInset - closeFrame.size.height);
	CGFloat pitch = [miniBtn frame].origin.x - closeFrame.origin.x;
	if (pitch <= 0) {
		pitch = 20.0;
	}
	NSButton *buttons[3] = { closeBtn, miniBtn, zoomBtn };
	for (int i = 0; i < 3; i++) {
		NSRect bf = [buttons[i] frame];
		CGFloat targetX = leftInset + pitch * i;
		if (fabs(bf.origin.x - targetX) > 0.5 || fabs(bf.origin.y - targetY) > 0.5) {
			bf.origin.x = targetX;
			bf.origin.y = targetY;
			[buttons[i] setFrame:bf];
		}
	}
	return 1;
}

@interface SumiTrafficLightKeeper : NSObject {
	NSWindow *_window; // non-owning; associated object is released when window deallocates
	BOOL _applying;
}
- (instancetype)initWithWindow:(NSWindow *)window;
@end

@implementation SumiTrafficLightKeeper
- (instancetype)initWithWindow:(NSWindow *)window {
	self = [super init];
	if (self) {
		_window = window;
		NSNotificationCenter *nc = [NSNotificationCenter defaultCenter];
		NSArray<NSNotificationName> *names = @[
			NSWindowDidResizeNotification,
			NSWindowDidEndLiveResizeNotification,
			NSWindowDidBecomeKeyNotification,
			NSWindowDidResignKeyNotification,
			NSWindowDidExitFullScreenNotification,
			NSWindowDidDeminiaturizeNotification,
		];
		for (NSNotificationName name in names) {
			[nc addObserver:self selector:@selector(realign:) name:name object:window];
		}
		NSView *container = [[[window standardWindowButton:NSWindowCloseButton] superview] superview];
		if (container) {
			[container setPostsFrameChangedNotifications:YES];
			[nc addObserver:self selector:@selector(realign:) name:NSViewFrameDidChangeNotification object:container];
		}
		[self realign:nil];
	}
	return self;
}

- (void)dealloc {
	[[NSNotificationCenter defaultCenter] removeObserver:self];
	[super dealloc];
}

- (void)realign:(NSNotification *)note {
	(void)note;
	if (_applying) {
		return;
	}
	NSWindow *win = _window;
	if (!win) {
		return;
	}
	_applying = YES;
	sumiAlignTrafficLights(win, sumiHeaderHeight, sumiTrafficLightLeft);
	_applying = NO;
}
@end

static char sumiTrafficLightKeeperKey;
static char sumiOfflineURLKey;

static void sumiHandleNavigationFailure(id self, SEL _cmd, WKWebView *webView, WKNavigation *navigation, NSError *error) {
	(void)self;
	(void)_cmd;
	(void)navigation;
	if (!webView || !error) {
		return;
	}
	if ([error.domain isEqualToString:NSURLErrorDomain] && error.code == NSURLErrorCancelled) {
		return;
	}
	NSString *current = webView.URL.absoluteString;
	if (current && [current containsString:@"/desktop/offline"]) {
		return;
	}
	NSString *base = objc_getAssociatedObject(webView, &sumiOfflineURLKey);
	if (!base || base.length == 0) {
		return;
	}
	NSString *reason = error.localizedDescription ?: @"Unable to load the server.";
	NSString *encoded = [reason stringByAddingPercentEncodingWithAllowedCharacters:[NSCharacterSet URLQueryAllowedCharacterSet]];
	NSString *sep = [base containsString:@"?"] ? @"&" : @"?";
	NSString *target = [NSString stringWithFormat:@"%@%@reason=%@", base, sep, encoded ?: @""];
	NSURL *url = [NSURL URLWithString:target];
	if (url) {
		[webView loadRequest:[NSURLRequest requestWithURL:url]];
	}
}

static void sumiInstallNavigationFallback(WKWebView *webView, const char *offlineURLC) {
	if (!webView || !offlineURLC || offlineURLC[0] == '\0') {
		return;
	}
	NSString *offlineURL = [NSString stringWithUTF8String:offlineURLC];
	if (!offlineURL) {
		return;
	}
	objc_setAssociatedObject(webView, &sumiOfflineURLKey, offlineURL, OBJC_ASSOCIATION_COPY_NONATOMIC);
	id delegate = webView.navigationDelegate;
	if (!delegate) {
		return;
	}
	Class cls = object_getClass(delegate);
	if (!cls) {
		return;
	}
	SEL provSel = @selector(webView:didFailProvisionalNavigation:withError:);
	if (!class_respondsToSelector(cls, provSel)) {
		class_addMethod(cls, provSel, (IMP)sumiHandleNavigationFailure, "v@:@@@");
	}
	SEL navSel = @selector(webView:didFailNavigation:withError:);
	if (!class_respondsToSelector(cls, navSel)) {
		class_addMethod(cls, navSel, (IMP)sumiHandleNavigationFailure, "v@:@@@");
	}
}

static void sumiSetWindowOfflineFallback(void *nsWindowPtr, const char *offlineURLC) {
	if (!nsWindowPtr || ![NSThread isMainThread]) {
		return;
	}
	@autoreleasepool {
		NSWindow *window = (__bridge NSWindow *)nsWindowPtr;
		WKWebView *webView = sumiFindWebView(window);
		sumiInstallNavigationFallback(webView, offlineURLC);
	}
}

static int sumiInstallTrafficLightKeeper(NSWindow *window) {
	if (!window) {
		return 0;
	}
	SumiTrafficLightKeeper *existing = objc_getAssociatedObject(window, &sumiTrafficLightKeeperKey);
	if (existing) {
		return 1;
	}
	SumiTrafficLightKeeper *keeper = [[SumiTrafficLightKeeper alloc] initWithWindow:window];
	objc_setAssociatedObject(window, &sumiTrafficLightKeeperKey, keeper, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
	[keeper release];
	return 1;
}

static int sumiConfigureNativeWindowWebView(void *nsWindowPtr, int *refreshUnlockedOut, int *overscrollAppliedOut) {
	if (refreshUnlockedOut) *refreshUnlockedOut = 0;
	if (overscrollAppliedOut) *overscrollAppliedOut = 0;
	if (!nsWindowPtr || ![NSThread isMainThread]) {
		return 0;
	}
	@autoreleasepool {
		NSWindow *window = (__bridge NSWindow *)nsWindowPtr;
		sumiInstallTrafficLightKeeper(window);
		WKWebView *webView = sumiFindWebView(window);
		if (!webView) {
			return 0;
		}
		int unlocked = sumiDisable60FPSCapOnPreferences(webView.configuration.preferences);
		int overscroll = sumiDisableWebViewOverscroll(webView);
		if (refreshUnlockedOut) *refreshUnlockedOut = unlocked;
		if (overscrollAppliedOut) *overscrollAppliedOut = overscroll;
		return 1;
	}
}

static void sumiActivateApp(void) {
	if ([NSApp respondsToSelector:@selector(activate)]) {
		[NSApp activate];
	} else {
		[NSApp activateIgnoringOtherApps:YES];
	}
}

// Activates Sumi using macOS 14+ Cooperative Activation (with legacy fallback) so launcher
// yields (Beck / Raycast / Spotlight) and Dock reopen bring the window cleanly to front.
static int sumiActivateWindow(void *nsWindowPtr) {
	if (!nsWindowPtr || ![NSThread isMainThread]) {
		return 0;
	}
	@autoreleasepool {
		NSWindow *window = (__bridge NSWindow *)nsWindowPtr;
		sumiInstallTrafficLightKeeper(window);
		sumiActivateApp();
		if (![window isVisible] || ![window isKeyWindow]) {
			[window makeKeyAndOrderFront:nil];
		}
		return 1;
	}
}

// Re-asserts foreground focus only if the window is still visible and not yet active+key,
// so a delayed follow-up never resurrects a closed window or redundantly steals focus.
static int sumiActivateWindowIfVisible(void *nsWindowPtr) {
	if (!nsWindowPtr || ![NSThread isMainThread]) {
		return 0;
	}
	@autoreleasepool {
		NSWindow *window = (__bridge NSWindow *)nsWindowPtr;
		if (![window isVisible]) {
			return 0;
		}
		if ([NSApp isActive] && [window isKeyWindow]) {
			return 0;
		}
		sumiActivateApp();
		[window makeKeyAndOrderFront:nil];
		return 1;
	}
}

static int sumiProbeActivateIfVisibleHiddenWindow(void) {
	@autoreleasepool {
		NSWindow *w = [[NSWindow alloc]
			initWithContentRect:NSMakeRect(0, 0, 320, 200)
			styleMask:NSWindowStyleMaskTitled
			backing:NSBackingStoreBuffered
			defer:NO];
		[w orderOut:nil];
		int res = sumiActivateWindowIfVisible((__bridge void *)w);
		[w release];
		return res;
	}
}

static void sumiProbeActivationSelectors(int *appRespondsOut, int *winRespondsOut) {
	BOOL hasActivate = [[NSApplication class] instancesRespondToSelector:@selector(activate)] ||
		[[NSApplication class] instancesRespondToSelector:@selector(activateIgnoringOtherApps:)];
	*appRespondsOut = hasActivate ? 1 : 0;
	*winRespondsOut = [[NSWindow class] instancesRespondToSelector:@selector(makeKeyAndOrderFront:)] ? 1 : 0;
}

static void sumiProbeTrafficLightAlignment(
	double *centerYOut,
	double *leftOut,
	double *containerTopGapOut,
	double *pitchOut,
	double *afterResizeCenterYOut,
	int *alignedOut
) {
	@autoreleasepool {
		NSWindow *w = [[NSWindow alloc]
			initWithContentRect:NSMakeRect(0, 0, 800, 600)
			styleMask:(NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable | NSWindowStyleMaskFullSizeContentView)
			backing:NSBackingStoreBuffered
			defer:NO];
		w.titlebarAppearsTransparent = YES;
		w.titleVisibility = NSWindowTitleHidden;
		[w layoutIfNeeded];
		*alignedOut = sumiInstallTrafficLightKeeper(w);
		NSButton *closeBtn = [w standardWindowButton:NSWindowCloseButton];
		NSButton *miniBtn = [w standardWindowButton:NSWindowMiniaturizeButton];
		NSView *container = [[closeBtn superview] superview];
		NSView *themeFrame = [container superview];
		NSRect cFrame = [container frame];
		NSRect tfBounds = [themeFrame bounds];
		*containerTopGapOut = (double)(tfBounds.size.height - (cFrame.origin.y + cFrame.size.height));
		NSRect btnInWin = [closeBtn convertRect:[closeBtn bounds] toView:nil];
		*centerYOut = (double)(w.frame.size.height - (btnInWin.origin.y + btnInWin.size.height / 2.0));
		*leftOut = (double)btnInWin.origin.x;
		*pitchOut = (double)([miniBtn frame].origin.x - [closeBtn frame].origin.x);

		[w setFrame:NSMakeRect(0, 0, 1024, 720) display:NO];
		[w layoutIfNeeded];
		NSRect afterWin = [closeBtn convertRect:[closeBtn bounds] toView:nil];
		*afterResizeCenterYOut = (double)(w.frame.size.height - (afterWin.origin.y + afterWin.size.height / 2.0));
		[w release];
	}
}

static void sumiProbeWebViewOverscrollDisable(
	int *rbBefore, int *rbAfter,
	int *bvBefore, int *bvAfter,
	int *bhBefore, int *bhAfter,
	int *appliedOut
) {
	@autoreleasepool {
		WKWebView *webView = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 320, 240)];
		*rbBefore = sumiReadBoolSelector(webView, @"_rubberBandingEnabled");
		*bvBefore = sumiReadBoolSelector(webView, @"_alwaysBounceVertical");
		*bhBefore = sumiReadBoolSelector(webView, @"_alwaysBounceHorizontal");
		*appliedOut = sumiDisableWebViewOverscroll(webView);
		*rbAfter = sumiReadBoolSelector(webView, @"_rubberBandingEnabled");
		*bvAfter = sumiReadBoolSelector(webView, @"_alwaysBounceVertical");
		*bhAfter = sumiReadBoolSelector(webView, @"_alwaysBounceHorizontal");
	}
}

static int sumiRead60FPSCapOnPreferences(WKPreferences *prefs) {
	if (!prefs) {
		return -1;
	}
	NSString *targetKey = @"PreferPageRenderingUpdatesNear60FPSEnabled";
	SEL listSel = NSSelectorFromString(@"_features");
	SEL isSel = NSSelectorFromString(@"_isEnabledForFeature:");
	SEL keySel = NSSelectorFromString(@"key");
	Class prefsClass = [WKPreferences class];
	if (![prefsClass respondsToSelector:listSel] || ![prefs respondsToSelector:isSel]) {
		return -1;
	}
	NSArray *features = ((id (*)(id, SEL))objc_msgSend)(prefsClass, listSel);
	if (![features isKindOfClass:[NSArray class]]) {
		return -1;
	}
	for (id feature in features) {
		if (![feature respondsToSelector:keySel]) {
			continue;
		}
		id key = ((id (*)(id, SEL))objc_msgSend)(feature, keySel);
		if ([key isKindOfClass:[NSString class]] && [(NSString *)key isEqualToString:targetKey]) {
			return ((BOOL (*)(id, SEL, id))objc_msgSend)(prefs, isSel, feature) ? 1 : 0;
		}
	}
	return -1;
}

static void sumiProbe60FPSCapToggle(int *beforeOut, int *afterOut, int *okOut) {
	@autoreleasepool {
		WKPreferences *prefs = [[WKPreferences alloc] init];
		*beforeOut = sumiRead60FPSCapOnPreferences(prefs);
		*okOut = sumiDisable60FPSCapOnPreferences(prefs);
		*afterOut = sumiRead60FPSCapOnPreferences(prefs);
	}
}
*/
import "C"

import (
	"log/slog"
	"sync/atomic"
	"time"
	"unsafe"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"
)

func configureNativeWindowWebView(nativeWindow unsafe.Pointer) (found, refreshUnlocked bool, overscrollApplied int) {
	if nativeWindow == nil {
		return false, false, 0
	}
	var unlocked, overscroll C.int
	ok := C.sumiConfigureNativeWindowWebView(nativeWindow, &unlocked, &overscroll)
	return ok != 0, unlocked != 0, int(overscroll)
}

func activateNativeWindow(nativeWindow unsafe.Pointer) bool {
	if nativeWindow == nil {
		return false
	}
	return C.sumiActivateWindow(nativeWindow) != 0
}

func activateNativeWindowIfVisible(nativeWindow unsafe.Pointer) bool {
	if nativeWindow == nil {
		return false
	}
	return C.sumiActivateWindowIfVisible(nativeWindow) != 0
}

func probeActivationSelectors() (appResponds, winResponds bool) {
	var appOK, winOK C.int
	C.sumiProbeActivationSelectors(&appOK, &winOK)
	return appOK != 0, winOK != 0
}

func probeActivateIfVisibleHiddenWindow() bool {
	return C.sumiProbeActivateIfVisibleHiddenWindow() != 0
}

func probeHighRefreshRateToggle() (before, after int, ok bool) {
	var b, a, o C.int
	C.sumiProbe60FPSCapToggle(&b, &a, &o)
	return int(b), int(a), o != 0
}

type overscrollProbeResult struct {
	rubberBandBefore, rubberBandAfter int
	bounceVBefore, bounceVAfter       int
	bounceHBefore, bounceHAfter       int
	applied                           int
}

func probeWebViewOverscrollDisable() overscrollProbeResult {
	var rbB, rbA, bvB, bvA, bhB, bhA, applied C.int
	C.sumiProbeWebViewOverscrollDisable(&rbB, &rbA, &bvB, &bvA, &bhB, &bhA, &applied)
	return overscrollProbeResult{
		rubberBandBefore: int(rbB),
		rubberBandAfter:  int(rbA),
		bounceVBefore:    int(bvB),
		bounceVAfter:     int(bvA),
		bounceHBefore:    int(bhB),
		bounceHAfter:     int(bhA),
		applied:          int(applied),
	}
}

type trafficLightProbeResult struct {
	centerY            float64
	left               float64
	containerTopGap    float64
	pitch              float64
	afterResizeCenterY float64
	aligned            bool
}

func probeTrafficLightAlignment() trafficLightProbeResult {
	var cy, l, g, p, rcy C.double
	var ok C.int
	C.sumiProbeTrafficLightAlignment(&cy, &l, &g, &p, &rcy, &ok)
	return trafficLightProbeResult{
		centerY:            float64(cy),
		left:               float64(l),
		containerTopGap:    float64(g),
		pitch:              float64(p),
		afterResizeCenterY: float64(rcy),
		aligned:            ok != 0,
	}
}

// attachNativeWebViewConfig applies macOS WKWebView settings (120Hz ProMotion refresh and
// overscroll/rubber-band disable) as soon as the main WebviewWindow's native NSWindow exists.
// It returns a synchronous main-thread helper that guarantees configuration has run before reveal.
func attachNativeWebViewConfig(app *application.App, window *application.WebviewWindow, offlineBaseURL string, logger *slog.Logger) func() {
	var done atomic.Bool
	applyNow := func() {
		if done.Load() || window == nil {
			return
		}
		found, refreshUnlocked, overscrollApplied := configureNativeWindowWebView(window.NativeWindow())
		if !found {
			return
		}
		if offlineBaseURL != "" {
			cURL := C.CString(offlineBaseURL)
			C.sumiSetWindowOfflineFallback(window.NativeWindow(), cURL)
			C.free(unsafe.Pointer(cURL))
		}
		done.Store(true)
		logger.Info(
			"Configured native WKWebView",
			"high_refresh_unlocked", refreshUnlocked,
			"overscroll_flags_disabled", overscrollApplied,
		)
	}
	tryConfigure := func() {
		if done.Load() {
			return
		}
		application.InvokeAsync(applyNow)
	}
	app.Event.OnApplicationEvent(events.Common.ApplicationStarted, func(*application.ApplicationEvent) {
		tryConfigure()
	})
	window.OnWindowEvent(events.Common.WindowShow, func(*application.WindowEvent) {
		tryConfigure()
	})
	return applyNow
}

var activateFollowUpGen atomic.Uint64

func showAndActivateWindow(window *application.WebviewWindow, ensureConfigured func(), followUpDelay time.Duration) {
	if window == nil {
		return
	}
	gen := activateFollowUpGen.Add(1)
	application.InvokeAsync(func() {
		if ensureConfigured != nil {
			ensureConfigured()
		}
		window.UnMinimise()
		if !window.IsVisible() {
			window.Show()
		}
		activateNativeWindow(window.NativeWindow())
	})
	if followUpDelay > 0 {
		time.AfterFunc(followUpDelay, func() {
			if activateFollowUpGen.Load() != gen {
				return
			}
			application.InvokeAsync(func() {
				if activateFollowUpGen.Load() != gen {
					return
				}
				activateNativeWindowIfVisible(window.NativeWindow())
			})
		})
	}
}
