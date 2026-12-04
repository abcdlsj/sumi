//go:build darwin

package main

/*
#cgo CFLAGS: -x objective-c
#cgo LDFLAGS: -framework Cocoa

#import <Cocoa/Cocoa.h>
#import <dispatch/dispatch.h>
#include <stddef.h>
#include <stdint.h>

static int sumiIsPNGHeader(const void *bytes, size_t length) {
	if (!bytes || length < 8) {
		return 0;
	}
	const uint8_t *p = (const uint8_t *)bytes;
	return p[0] == 0x89 && p[1] == 0x50 && p[2] == 0x4E && p[3] == 0x47 &&
		p[4] == 0x0D && p[5] == 0x0A && p[6] == 0x1A && p[7] == 0x0A;
}

static int sumiWriteImageToPasteboardOnMain(NSData *pngData, NSData *tiffData) {
	NSPasteboard *pb = [NSPasteboard generalPasteboard];
	if (!pb) {
		return 0;
	}
	NSMutableArray<NSPasteboardType> *types = [NSMutableArray arrayWithCapacity:2];
	if (pngData) {
		[types addObject:NSPasteboardTypePNG];
	}
	if (tiffData) {
		[types addObject:NSPasteboardTypeTIFF];
	}
	if ([types count] == 0) {
		return 0;
	}
	[pb clearContents];
	[pb declareTypes:types owner:nil];
	BOOL ok = NO;
	if (pngData && [pb setData:pngData forType:NSPasteboardTypePNG]) {
		ok = YES;
	}
	if (tiffData && [pb setData:tiffData forType:NSPasteboardTypeTIFF]) {
		ok = YES;
	}
	return ok ? 1 : 0;
}

static int sumiCopyImageToClipboard(const void *bytes, size_t length) {
	if (!bytes || length == 0) {
		return 0;
	}
	@autoreleasepool {
		NSData *raw = [NSData dataWithBytes:bytes length:length];
		NSImage *image = [[[NSImage alloc] initWithData:raw] autorelease];
		if (!image) {
			return 0;
		}
		NSData *tiffData = [image TIFFRepresentation];
		NSData *pngData = nil;
		if (sumiIsPNGHeader(bytes, length)) {
			pngData = raw;
		} else if (tiffData) {
			NSBitmapImageRep *rep = [NSBitmapImageRep imageRepWithData:tiffData];
			if (rep) {
				pngData = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
			}
		}
		if (!pngData && !tiffData) {
			return 0;
		}

		__block int result = 0;
		if ([NSThread isMainThread]) {
			result = sumiWriteImageToPasteboardOnMain(pngData, tiffData);
		} else {
			dispatch_sync(dispatch_get_main_queue(), ^{
				@autoreleasepool {
					result = sumiWriteImageToPasteboardOnMain(pngData, tiffData);
				}
			});
		}
		return result;
	}
}
*/
import "C"

import (
	"errors"
	"unsafe"
)

func copyImageToClipboard(data []byte) error {
	if len(data) == 0 {
		return errors.New("image payload is empty")
	}
	if C.sumiCopyImageToClipboard(unsafe.Pointer(&data[0]), C.size_t(len(data))) == 0 {
		return errors.New("unable to copy image to clipboard")
	}
	return nil
}
