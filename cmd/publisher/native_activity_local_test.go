package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"socialpublisher/internal/account"
	"socialpublisher/internal/api"
	"socialpublisher/internal/backroomactivity"
	"socialpublisher/internal/model"
	"socialpublisher/internal/provider"
	xprovider "socialpublisher/internal/provider/x"
	"socialpublisher/internal/security"
	"socialpublisher/internal/store"
	"socialpublisher/internal/worker"
)

type localActivityTransport func(*http.Request) (*http.Response, error)
func (f localActivityTransport) RoundTrip(r *http.Request) (*http.Response,error) { return f(r) }

// Uses the real Go API, worker, X adapter, native RPC client and file-backed
// NativeDatabase handlers. Local control requests are test-only; no serving
// controller, real grant, actual provider or installed host is qualified.
func TestLocalNativeActivitySender(t *testing.T) {
	base := os.Getenv("SPAWN_LOCAL_PUBLISHER_RPC")
	if base == "" { t.Skip("run the explicit local native activity bridge") }
	endpoint, err := url.Parse(base)
	if err != nil || endpoint.Scheme != "http" || endpoint.Hostname() != "127.0.0.1" ||
		endpoint.Port() == "" || endpoint.Path != "" || endpoint.User != nil ||
		endpoint.RawQuery != "" || endpoint.Fragment != "" { t.Fatal("fixture must be explicit loopback HTTP") }
	session := os.Getenv("SPAWN_LOCAL_PUBLISHER_SESSION")
	ctx,cancel := context.WithTimeout(context.Background(),60*time.Second)
	defer cancel()
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	transport.DialContext = func(ctx context.Context, network, address string) (net.Conn,error) {
		if address != "publisher-storage.internal:80" { return nil,errors.New("nonfixture network denied") }
		return (&net.Dialer{}).DialContext(ctx,network,endpoint.Host)
	}
	// NewNative clones the default transport. Only this local test overrides
	// the dial target; the production URL/credentials/constructor stay intact.
	newNative := func() *store.Native {
		original := http.DefaultTransport
		http.DefaultTransport = transport
		db,err := store.NewNative(store.NativeStorageURL,session)
		http.DefaultTransport = original
		if err != nil { t.Fatal(err) }
		return db
	}
	controlTransport := &http.Transport{Proxy:nil}
	defer controlTransport.CloseIdleConnections()
	controlClient := &http.Client{Transport:controlTransport,Timeout:5*time.Second,
		CheckRedirect:func(*http.Request,[]*http.Request)error{return errors.New("redirect refused")}}
	control := func(path string) {
		req,err:=http.NewRequestWithContext(ctx,http.MethodPost,base+"/fixture/"+path,nil)
		if err!=nil {t.Fatal(err)}
		req.Header.Set("X-Fixture-Session",session)
		res,err:=controlClient.Do(req)
		if err!=nil {t.Fatal(err)}
		defer res.Body.Close()
		if res.StatusCode!=200 {t.Fatal("fixture control failed",path,res.StatusCode)}
	}
	db := newNative()
	defer func(){db.Close()}()
	if err:=db.Ping(ctx);err!=nil{t.Fatal(err)}
	owner:=model.Principal{TenantID:"fixture-project",Subject:"fixture-owner"}
	vault,err:=security.NewVault(map[string][]byte{"local":bytes.Repeat([]byte{2},32)},"local")
	if err!=nil{t.Fatal(err)}
	a:=model.Account{ID:"fixture-account",Owner:owner,Platform:model.X,Identity:model.Identity{ID:"42",Username:"SpawnBackrooms"},
		TokenExpiresAt:time.Now().Add(time.Hour),AuthorizationStartedAt:time.Now().Add(-time.Second)}
	tokenBytes,_:=json.Marshal(model.Token{AccessToken:"local-fixture",ProviderUserID:"42",ExpiresAt:a.TokenExpiresAt})
	a.EncryptedToken,err=vault.Seal(tokenBytes,a.TokenAAD());if err!=nil{t.Fatal(err)}
	guard,release,err:=db.AcquireIdentity(ctx,model.X,"42");if err!=nil{t.Fatal(err)}
	_,err=db.UpsertAccount(guard,a);release();if err!=nil{t.Fatal(err)}
	sends:=0
	reads:=0
	x:=xprovider.New(provider.Config{HTTPClient:&http.Client{Transport:localActivityTransport(func(r *http.Request)(*http.Response,error){
		if r.Method==http.MethodGet && r.URL.Path=="/2/users/me" {
			reads++
			return &http.Response{StatusCode:200,Header:make(http.Header),Body:io.NopCloser(strings.NewReader("{\"data\":{\"id\":\"42\",\"username\":\"SpawnBackrooms\",\"name\":\"Fixture\"}}")),Request:r},nil
		}
		if r.Method==http.MethodPost && r.URL.Path=="/2/tweets" {
			sends++
			return nil,errors.New("fixture lost provider response after one create attempt")
		}
		t.Fatal("unexpected provider request",r.Method,r.URL.Path)
		return nil,errors.New("fixture denied")
	})}})
	registry:=provider.Registry{model.X:x}
	media,err:=security.NewMediaFetcher([]string{"fixture.invalid"},1<<20);if err!=nil{t.Fatal(err)}
	jwt,err:=security.NewJWT(bytes.Repeat([]byte{1},32),"spawn-lifecycle-service","spawn-lifecycle-publisher");if err!=nil{t.Fatal(err)}
	serviceToken,err:=jwt.Mint(api.LifecycleService,5*time.Minute,time.Now());if err!=nil{t.Fatal(err)}
	ordinaryJWT,err:=security.NewJWT(bytes.Repeat([]byte{3},32),"fixture","publisher");if err!=nil{t.Fatal(err)}
	allowed:=false
	var expected model.BackroomActivityPermit
	authorize:=func(_ context.Context,p model.BackroomActivityPermit)(bool,error){if p!=expected{t.Fatal("wrong permit",p)};return allowed,nil}
	tokens:=&account.Manager{Store:db,Vault:vault,Adapters:registry}
	server:=&api.Server{Store:db,JWT:ordinaryJWT,Tokens:tokens,Adapters:registry,Vault:vault,Media:media,
		Lifecycle:&api.LifecycleGrant{JWT:jwt,Owner:owner,AccountID:a.ID,ProviderUserID:"42",
			BackroomActivityDraftsEnabled:true,BackroomActivityPublishEnabled:true,BackroomActivityAuthority:authorize}}
	engine:=&worker.Engine{Store:db,Tokens:tokens,Adapters:registry,Media:media,
		BackroomActivityAuthority:authorize,BackroomActivityProviderID:"42",JobTimeout:15*time.Second,LeaseDuration:30*time.Second}
	call:=func(method,path string,body []byte,want int)*httptest.ResponseRecorder{
		request:=httptest.NewRequest(method,path,bytes.NewReader(body))
		request.Header.Set("Authorization","Bearer "+serviceToken)
		if body!=nil{request.Header.Set("Content-Type","application/json")}
		response:=httptest.NewRecorder();server.Handler().ServeHTTP(response,request)
		if want>=0 && response.Code!=want{t.Fatalf("%s %s: got %d want %d: %s",method,path,response.Code,want,response.Body.String())}
		if want<0 && response.Code<400{t.Fatalf("lost reply reported success: %d",response.Code)}
		return response
	}
	reopen:=func(){
		db.Close()
		control("reopen")
		db=newNative();tokens.Store=db;server.Store=db;engine.Store=db
		if err:=db.Ping(ctx);err!=nil{t.Fatal(err)}
	}
	source:=os.Getenv("SPAWN_LOCAL_SOURCE_SHA256")
	if source==""{source=backroomactivity.Digest("synthetic reviewed output")}
	if !backroomactivity.ValidDigest(source){t.Fatal("invalid fixture source digest")}
	const drafts="/v1/lifecycle/backroom-activity/drafts"
	const admissions="/v1/lifecycle/backroom-activity/admissions"
	// Explicit held-only composition mode consumes the exact closed envelope
	// selected by the mounted Creator runner, not a substitute draft generated here.
	// All inputs remain test-only; this is not an admission or an output review.
	if raw := os.Getenv("SPAWN_LOCAL_CREATOR_DRAFT_JSON"); raw != "" {
		selection := os.Getenv("SPAWN_LOCAL_CREATOR_SELECTION_JSON")
		var in backroomactivity.DraftInput
		if len(raw) > 8192 || selection == "" || len(selection) > 32768 ||
			json.Unmarshal([]byte(raw), &in) != nil || in.Kind != "evidence_ready" ||
			in.SourceSHA256 != backroomactivity.Digest(selection) || in.SourceSHA256 != source {
			t.Fatal("invalid exact Creator held-only fixture selection")
		}
		d, err := backroomactivity.NewHeldDraft(in, a.ID)
		if err != nil { t.Fatal(err) }
		server.Lifecycle.BackroomActivityPublishEnabled = false
		control("drop-draft")
		call("POST", drafts, []byte(raw), -1)
		reopen()
		original := call("GET", drafts+"/"+in.EventID, nil, 200)
		var retained backroomactivity.HeldDraft
		if err := json.Unmarshal(original.Body.Bytes(), &retained); err != nil || retained != d {
			t.Fatal("original Creator draft differs after reopen", err)
		}
		if replay := call("POST", drafts, []byte(raw), 200); replay.Body.String() != original.Body.String() {
			t.Fatal("exact Creator draft replay differs")
		}
		changed := in
		changed.Summary = "Changed fixture summary"
		modified, err := json.Marshal(changed)
		if err != nil { t.Fatal(err) }
		call("POST", drafts, modified, 409)
		if again := call("GET", drafts+"/"+in.EventID, nil, 200); again.Body.String() != original.Body.String() {
			t.Fatal("changed request altered retained original")
		}
		if err := engine.RunOnce(ctx); !errors.Is(err, store.ErrNoWork) { t.Fatal("held draft became runnable", err) }
		if reads != 0 || sends != 0 { t.Fatal("held-only scenario touched provider") }
		t.Logf("exact Creator projection retained: event=%s source=%s text=%s; zero targets and provider calls", in.EventID, in.SourceSHA256, d.TextSHA256)
		return
	}
	if os.Getenv("SPAWN_LOCAL_CREATOR_SELECTION_JSON") != "" {
		t.Fatal("selection supplied without exact draft")
	}
	reviewRefs := fixtureReviewRefs(t)
	for _,label:=range []string{"cancel","uncertain"}{
		in:=backroomactivity.DraftInput{Schema:backroomactivity.Schema,WorkRef:backroomactivity.Digest("fixture-work-"+label),
			SourceSHA256:source,AccountRef:a.ID,Kind:"result_verified",Room:"Fixture Creator",Summary:"Synthetic reviewed output",URL:"https://spawnbackrooms.com/fixture"}
		in.EventID=in.EventKey()
		d,err:=backroomactivity.NewHeldDraft(in,a.ID);if err!=nil{t.Fatal(err)}
		raw,_:=json.Marshal(in)
		if label=="cancel"{
			control("drop-draft");call("POST",drafts,raw,-1);reopen()
		}
		first:=call("POST",drafts,raw,200)
		got:=call("GET",drafts+"/"+in.EventID,nil,200)
		if first.Body.String()!=got.Body.String(){t.Fatal("held draft changed")}
		var attached string
		if reviewRefs != nil {
			attached = checkFixtureReview(t, reviewRefs, label, d, call, control, reopen)
		}
		admit:=backroomactivity.Admission{EventID:in.EventID,AccountRef:a.ID,TextSHA256:d.TextSHA256,
			PolicySHA256:backroomactivity.Digest("fixture policy"),ExpiresAtMS:time.Now().Add(2*time.Minute).UnixMilli()}
		body,_:=json.Marshal(admit)
		hash:=security.Hash(string(body));expected=admit.Permit(hash)
		receipt:="/v1/lifecycle/receipts/"+in.EventID+"?request_hash="+hash
		allowed=false
		beforeReads:=reads
		call("POST",admissions,body,403)
		if reads!=beforeReads || sends!=0{t.Fatal("unapproved draft reached provider")}
		allowed=true
		if label=="cancel"{
			control("drop-post");call("POST",admissions,body,-1);reopen()
		}else{call("POST",admissions,body,201)}
		var retained struct{Post model.Post}
		if err:=json.Unmarshal(call("GET",receipt,nil,200).Body.Bytes(),&retained);err!=nil{t.Fatal(err)}
		if len(retained.Post.Targets)!=1 || retained.Post.Targets[0].Content.Text!=d.Text{t.Fatal("original queue receipt differs")}
		if label=="cancel"{allowed=false}
		if err:=engine.RunOnce(ctx);err!=nil{t.Fatal(err)}
		if label=="cancel"{
			if sends!=0{t.Fatal("withdrawn original was sent")}
			call("POST","/v1/lifecycle/receipts/"+in.EventID+"/cancel?request_hash="+hash,[]byte("{}"),200)
		}else{
			if sends!=1{t.Fatal("uncertain original did not execute exactly one provider mutation")}
			if reviewRefs != nil {
				reopen()
			}
			if err:=engine.RunOnce(ctx);!errors.Is(err,store.ErrNoWork){t.Fatal("unsafe original became runnable",err)}
		}
		var terminal struct{Post model.Post}
		if err:=json.Unmarshal(call("GET",receipt,nil,200).Body.Bytes(),&terminal);err!=nil{t.Fatal(err)}
		want:="cancelled";if label=="uncertain"{want="needs_attention"}
		if terminal.Post.ID!=retained.Post.ID || terminal.Post.Targets[0].Status!=want{t.Fatal("wrong retained terminal original",terminal.Post)}
		if got:=call("GET",drafts+"/"+in.EventID,nil,200);got.Body.String()!=first.Body.String(){t.Fatal("held evidence changed after queue outcome")}
		if reviewRefs != nil {
			checkFinalFixtureReview(t, reviewRefs, label, in, attached, call)
			if label == "uncertain" && sends != 1 { t.Fatal("revised draft caused another send") }
		}
	}
	t.Log("real Go API and worker, native RPC and SQLite: lost committed draft/post replies, reopen, current permission, withdrawal, cancellation, uncertain send; zero external requests")
}
