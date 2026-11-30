//go:build darwin

package main

import (
	"os"
	goruntime "runtime"
	"testing"
)

var mainThreadTasks = make(chan func())

func init() {
	goruntime.LockOSThread()
}

// TestMain keeps the process main OS thread available for WebKit/AppKit calls
// that assert isMainThread() while tests run on worker goroutines.
func TestMain(m *testing.M) {
	done := make(chan int, 1)
	go func() {
		done <- m.Run()
	}()
	for {
		select {
		case fn := <-mainThreadTasks:
			fn()
		case code := <-done:
			os.Exit(code)
		}
	}
}

func runOnMainThread(fn func()) {
	done := make(chan struct{})
	mainThreadTasks <- func() {
		defer close(done)
		fn()
	}
	<-done
}

func TestConfigureNativeWindowWebView(t *testing.T) {
	if found, _, _ := configureNativeWindowWebView(nil); found {
		t.Fatal("expected nil window handle to return found=false")
	}

	var before, after int
	var ok bool
	runOnMainThread(func() {
		before, after, ok = probeHighRefreshRateToggle()
	})
	if before == -1 {
		t.Skip("WebKit PreferPageRenderingUpdatesNear60FPSEnabled feature not exposed on this macOS version")
	}
	if before != 1 {
		t.Fatalf("expected 60fps cap enabled by default, got %d", before)
	}
	if !ok {
		t.Fatal("expected 60fps cap disable helper to succeed")
	}
	if after != 0 {
		t.Fatalf("expected 60fps cap disabled after toggle, got %d", after)
	}
}

func TestDisableNativeWebViewOverscroll(t *testing.T) {
	var res overscrollProbeResult
	runOnMainThread(func() {
		res = probeWebViewOverscrollDisable()
	})
	if res.rubberBandBefore == -1 && res.bounceVBefore == -1 && res.bounceHBefore == -1 {
		t.Skip("WKWebView rubber-banding SPI not exposed on this macOS version")
	}
	if res.applied == 0 {
		t.Fatal("expected at least one overscroll flag to be disabled")
	}
	if res.rubberBandBefore != -1 && res.rubberBandAfter != 0 {
		t.Fatalf("expected _rubberBandingEnabled=0 after disable, got %d", res.rubberBandAfter)
	}
	if res.bounceVBefore != -1 && res.bounceVAfter != 0 {
		t.Fatalf("expected _alwaysBounceVertical=0 after disable, got %d", res.bounceVAfter)
	}
	if res.bounceHBefore != -1 && res.bounceHAfter != 0 {
		t.Fatalf("expected _alwaysBounceHorizontal=0 after disable, got %d", res.bounceHAfter)
	}
}

func TestAlignTrafficLightsForCompactCorners(t *testing.T) {
	var res trafficLightProbeResult
	runOnMainThread(func() {
		res = probeTrafficLightAlignment()
	})
	if !res.aligned {
		t.Fatal("expected traffic lights alignment keeper to succeed")
	}
	if res.containerTopGap < -0.5 || res.containerTopGap > 0.5 {
		t.Fatalf("expected titlebar container flush with window top (gap=0), got %.2f", res.containerTopGap)
	}
	if res.centerY < 25.0 || res.centerY > 27.0 {
		t.Fatalf("expected traffic lights vertically centered on 52px header (~26pt), got %.2f", res.centerY)
	}
	if res.left < 15.5 || res.left > 16.5 {
		t.Fatalf("expected traffic lights left inset ~16pt, got %.2f", res.left)
	}
	if res.pitch < 19.0 || res.pitch > 25.0 {
		t.Fatalf("expected native traffic light pitch (20-23pt), got %.2f", res.pitch)
	}
	if res.afterResizeCenterY < 25.0 || res.afterResizeCenterY > 27.0 {
		t.Fatalf("expected keeper to preserve centerY ~26pt after resize, got %.2f", res.afterResizeCenterY)
	}
}

func TestActivateNativeWindowSafetyAndSelectors(t *testing.T) {
	if activateNativeWindow(nil) {
		t.Fatal("expected nil window handle to return false")
	}
	if activateNativeWindowIfVisible(nil) {
		t.Fatal("expected nil window handle to return false")
	}
	var appOK, winOK bool
	runOnMainThread(func() {
		appOK, winOK = probeActivationSelectors()
	})
	if !appOK {
		t.Fatal("expected NSApplication to respond to activateIgnoringOtherApps:")
	}
	if !winOK {
		t.Fatal("expected NSWindow to respond to makeKeyAndOrderFront:")
	}
	var hiddenActivated bool
	runOnMainThread(func() {
		hiddenActivated = probeActivateIfVisibleHiddenWindow()
	})
	if hiddenActivated {
		t.Fatal("expected hidden window follow-up activation to return false")
	}
}
