module github.com/superdurable/dex/web/scripts/oss-latency-sim

go 1.26.0

require (
	github.com/superdurable/dex/sdk-go v0.0.0
	golang.org/x/net v0.49.0
	google.golang.org/grpc v1.79.3
)

require (
	golang.org/x/sys v0.40.0 // indirect
	golang.org/x/text v0.33.0 // indirect
	google.golang.org/genproto/googleapis/rpc v0.0.0-20251202230838-ff82c1b0f217 // indirect
	google.golang.org/protobuf v1.36.11 // indirect
)

replace github.com/superdurable/dex/sdk-go => ../../../sdk-go
