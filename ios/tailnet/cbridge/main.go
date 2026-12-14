package main

/*
#include <stdlib.h>
*/
import "C"

import (
	"encoding/json"
	"sync"
	"unsafe"

	"github.com/abcdlsj/sumi/ios/tailnet/bridge"
)

var (
	mgrOnce sync.Once
	mgr     *bridge.Manager
)

func manager() *bridge.Manager {
	mgrOnce.Do(func() {
		mgr = bridge.NewManager()
	})
	return mgr
}

func toJSONCString(v any) *C.char {
	b, err := json.Marshal(v)
	if err != nil {
		return C.CString(`{"state":"error","last_error":"marshal failed"}`)
	}
	return C.CString(string(b))
}

//export SumiTailnetSetSystemProxy
func SumiTailnetSetSystemProxy(proxyURL *C.char) *C.char {
	type resp struct {
		OK    bool   `json:"ok"`
		Error string `json:"error,omitempty"`
	}
	if err := bridge.SetSystemProxy(C.GoString(proxyURL)); err != nil {
		return toJSONCString(resp{OK: false, Error: err.Error()})
	}
	return toJSONCString(resp{OK: true})
}

//export SumiTailnetStart
func SumiTailnetStart(stateDir, hostname, authKey *C.char) *C.char {
	st, err := manager().Start(C.GoString(stateDir), C.GoString(hostname), C.GoString(authKey))
	if err != nil && st.LastError == "" {
		st.State = bridge.StateError
		st.LastError = err.Error()
	}
	return toJSONCString(st)
}

//export SumiTailnetStatus
func SumiTailnetStatus() *C.char {
	return toJSONCString(manager().Status())
}

//export SumiTailnetResume
func SumiTailnetResume() *C.char {
	return toJSONCString(manager().Resume())
}

//export SumiTailnetWaitReady
func SumiTailnetWaitReady(timeoutMs C.int) *C.char {
	return toJSONCString(manager().WaitReady(int(timeoutMs)))
}

//export SumiTailnetSetTarget
func SumiTailnetSetTarget(targetURL *C.char) *C.char {
	res := manager().SetTarget(C.GoString(targetURL))
	return toJSONCString(res)
}

//export SumiTailnetDiscover
func SumiTailnetDiscover(timeoutMs C.int) *C.char {
	res := manager().DiscoverServers(int(timeoutMs))
	return toJSONCString(res)
}

//export SumiTailnetLogout
func SumiTailnetLogout() *C.char {
	type resp struct {
		OK    bool   `json:"ok"`
		Error string `json:"error,omitempty"`
	}
	if err := manager().Logout(); err != nil {
		return toJSONCString(resp{OK: false, Error: err.Error()})
	}
	return toJSONCString(resp{OK: true})
}

//export SumiTailnetStop
func SumiTailnetStop() *C.char {
	type resp struct {
		OK    bool   `json:"ok"`
		Error string `json:"error,omitempty"`
	}
	if err := manager().Stop(); err != nil {
		return toJSONCString(resp{OK: false, Error: err.Error()})
	}
	return toJSONCString(resp{OK: true})
}

//export SumiTailnetFreeMemory
func SumiTailnetFreeMemory() {
	bridge.FreeMemory()
}

//export SumiTailnetFreeString
func SumiTailnetFreeString(s *C.char) {
	if s != nil {
		C.free(unsafe.Pointer(s))
	}
}

func main() {}
