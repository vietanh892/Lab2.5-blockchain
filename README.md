# Lab 2.5 · Mua bán tệp số bằng ETH

Alice đăng bản mã và bằng chứng Groth16 lên hợp đồng ký quỹ trên Ethereum cục bộ (Ganache). Bob đối chiếu digest của tệp, giá và thời hạn trước khi khóa ETH. Hợp đồng công bố khóa trong cùng giao dịch chuyển ETH cho Alice. Bob dùng ví đã ký quỹ để tải và giải mã tệp. Nếu giao dịch quá hạn, Bob có thể gọi hoàn tiền.

Hệ thống hỗ trợ tệp nhị phân từ 0 đến **992 byte**. Điều kiện hợp lệ là `V(m) = 1` khi digest Poseidon của `m` bằng giá trị `d` Bob đã biết từ trước. Hai bên dùng ETH thử nghiệm và cổng giao dịch riêng trên máy lab.

## Cài đặt và chạy nhanh

Yêu cầu Node.js 22 trở lên, npm và Internet khi cài lần đầu. Chạy tại thư mục gốc. Trên Windows dùng `npm.cmd` trong PowerShell. Trên Linux hoặc macOS dùng `npm`.

```powershell
npm.cmd ci
npm.cmd run setup
npm.cmd test
npm.cmd run demo
```

`setup` tải Powers of Tau (~38 MB, kiểm BLAKE2b-512) và trên Windows x64 tải Circom 2.2.3 (kiểm SHA-256). Lệnh biên dịch mạch, tạo hoặc kiểm tra zkey theo SHA-256 của R1CS, xuất verifier Groth16 và biên dịch Solidity. Có thể mất vài phút. Ganache có thể dùng bản Node.js dự phòng khi thiếu µWS.

`demo` dựng một chuỗi riêng, chạy các lệnh Alice và Bob qua API, rồi kiểm tra tệp nhận được giống từng byte với tệp gốc. Đường dẫn tệp nhận được xuất hiện cuối log.

## Thực hành với hai ví

### 1. Tạo ví, tính digest và chạy node

Chạy một lần trong cửa sổ PowerShell thứ nhất.

```powershell
$alice = npm.cmd --silent run trade -- wallet --out .local/alice.json
$bob = npm.cmd --silent run trade -- wallet --out .local/bob.json
npm.cmd run start -- --fund $alice --fund $bob
```

Node cấp 10 ETH thử nghiệm cho mỗi địa chỉ mới, lưu dữ liệu ở `.local/network`, và lắng nghe tại `http://127.0.0.1:8546`. Mặc định node tạo block khi có giao dịch và mỗi 3 giây khi rảnh. Giữ cửa sổ node mở trong lúc thao tác. Khi chạy lại với cùng thư mục dữ liệu, có thể dùng `npm.cmd start` để tiếp tục giao dịch cũ. Dùng `--data <thư-mục-mới>` nếu muốn tạo chuỗi riêng.

Trong cửa sổ thứ hai, đọc địa chỉ công khai và tính digest mẫu. Trong giao dịch thật, Bob lấy digest qua nguồn đáng tin cậy từ trước. Việc chạy lệnh trên tệp mẫu chung chỉ để thiết lập đầu vào cho demo.

```powershell
$alice = (Get-Content .local/alice.json -Raw | ConvertFrom-Json).address
$bob = (Get-Content .local/bob.json -Raw | ConvertFrom-Json).address
$digest = npm.cmd --silent run trade -- digest --file examples/message.txt
```

### 2. Alice tạo chào bán, Bob ký quỹ

```powershell
$offer = npm.cmd --silent run trade -- offer --wallet .local/alice.json --buyer $bob --file examples/message.txt --digest $digest --price 0.1 --blocks 30 --secret .local/sale-key.json | ConvertFrom-Json
$id = $offer.id
npm.cmd run trade -- status --id $id
npm.cmd run trade -- fund --wallet .local/bob.json --seller $alice --id $id --digest $digest --price 0.1 --blocks 30
```

Alice giữ riêng `.local/sale-key.json`. Chỉ chia sẻ địa chỉ ví, điều khoản và ID. Hợp đồng xác minh proof trước khi mở bán. Bob kiểm tra hai địa chỉ, digest, giá và thời hạn. Trước khi gửi ETH, CLI lưu điều khoản đã duyệt, mạng, hợp đồng, ID và mã băm bản mã cạnh ví tại `<đường-dẫn-ví>.<id>.receipt.json`. Giữ tệp này cùng ví để tải lại. Đây là biên nhận phê duyệt cục bộ. Dùng `status` để xác nhận trạng thái trên chuỗi.

### 3. Alice nhận ETH, Bob tải tệp

```powershell
npm.cmd run trade -- claim --wallet .local/alice.json --secret .local/sale-key.json
npm.cmd run trade -- download --wallet .local/bob.json --id $id --out .local/received.txt
Get-FileHash -Algorithm SHA256 -Path examples/message.txt,.local/received.txt
```

Alice phải claim trước `deadlineBlock` tính từ block fund. Mỗi lần tải, Bob ký challenge dùng một lần, hiệu lực 60 giây. CLI kiểm tra biên nhận và digest Poseidon trước khi ghi. SHA-256 chỉ dùng để đối chiếu hai tệp mẫu. Chọn đường dẫn mới khi tải lại vì CLI từ chối ghi đè.

### 4. Gian lận và quá hạn

- Trước khi Bob ký quỹ, thử dùng đúng lệnh `fund` với `--price 0.2`. CLI từ chối vì sai giá đã thỏa thuận. Sau khi ký quỹ và trước khi Alice nhận ETH, lệnh `download` bị từ chối.
- Tạo một chào bán mới với tên tệp khóa khác, ví dụ `.local/timeout-key.json`, và dùng `--blocks 3` trên cả hai lệnh `offer` và `fund`. Gán lại `$id` theo ID mới. Alice để giao dịch hết hạn. Dùng `status --id $id` đọc `deadlineBlock` và dùng `block` để xem chiều cao hiện tại. Khi chiều cao đạt hoặc vượt hạn, chạy lệnh dưới đây.

```powershell
npm.cmd run trade -- refund --id $id
npm.cmd run trade -- status --id $id
```

Khi node hoạt động và ví operator đủ ETH, lệnh trên yêu cầu operator trả gas qua `POST /refund` chỉ nhận trường `id`. Bob nhận lại toàn bộ tiền gốc ngay cả khi ví hết ETH. Nếu operator thiếu phí, bất kỳ ví có đủ gas nào cũng có thể chạy `npm.cmd run trade -- refund --id $id --wallet .local/alice.json` với đường dẫn ví của người trả phí. Chỉ buyer đã lưu nhận tiền. Không tự động hoàn. Phí fund vẫn do Bob chịu.

## Khởi động lại và đổi phiên bản

- Nếu mất kết nối lúc gửi, chạy `npm.cmd run trade -- status --id $id` trước khi thử lại. Nếu chưa nhận được ID sau lệnh offer, đọc riêng thuộc tính `id` trong tệp khóa. Chỉ fund lại khi còn `Open`. Với `Paid`, chạy lại download. Với `Funded` đã hết hạn, chạy refund. Không gửi lại khi đã `Refunded`.
- Dừng node bằng Ctrl+C trước khi sao lưu. Giữ đồng bộ toàn bộ thư mục `--data` (cả `chain/` và `operator.json`), `build/`, phiên bản mã nguồn, ví, biên nhận và khóa riêng. Khi khôi phục, dùng đúng bộ dữ liệu và phiên bản đó. Mất DB vĩnh viễn hoặc quay lui về bản sao cũ sau khi lộ khóa có thể phá vỡ bảo đảm của lab.
- Mạch và hợp đồng mới cần deployment mới. Hoàn tất các đơn cũ bằng phiên bản và bộ build cũ trước khi chuyển. Sau setup, dùng `npm.cmd run start -- --data .local/network-v2 --fund $alice --fund $bob` với thư mục mới, rồi dùng lại chính `--data .local/network-v2` khi khởi động lại. Không xóa DB hay tạo lại zkey cho chuỗi đang dùng. Node sẽ từ chối bytecode không khớp.

## Kịch bản kiểm thử tự động

Chạy `npm.cmd test` sau `setup`. Bộ kiểm thử dùng ví được tạo riêng, bằng chứng Groth16 thật, HTTP và bytecode Solidity chạy trong EVM.

| Kịch bản | Kiểm tra chính |
| --- | --- |
| Dữ liệu hoặc bằng chứng sai | Tệp sai digest, quá 992 byte, sửa bản mã hoặc digest đã chứng minh, đổi địa chỉ người mua hay trình bằng chứng từ ví khác đều bị từ chối. |
| Ký quỹ và truy cập trước thanh toán | Từ chối sai người mua, sai giá, lấy khóa trước thanh toán, nhận tiền khi chưa ký quỹ, hoàn tiền sớm và yêu cầu JSON-RPC đọc block đang chờ. |
| Thành công và chống trả hai lần | Từ chối khóa sai và người nhận tiền sai vai trò. Kiểm tra Alice nhận đúng khoản giá sau phí, Bob tải đủ 992 byte nhị phân, ví thứ ba không tải được, và các giao dịch lặp bị từ chối. |
| Hết hạn và khôi phục | Kiểm tra block sát hạn, nhiều đơn, ví còn ít hoặc hết ETH, operator và ví khác trả phí. Khởi động lại vẫn giữ ký quỹ và tải được file đã mua. |
| Ràng buộc và quyền đọc | Từ chối khóa 0 ở mạch, deployment hoặc biên nhận sai, challenge hết hạn, dùng lại hoặc gửi đồng thời. |

## Mã nguồn và phạm vi triển khai

- `circuits/file-sale.circom` định nghĩa cách kiểm tra tệp, bản mã và cam kết khóa.
- `contracts/FileEscrow.sol` quản lý chào bán, ký quỹ, thanh toán và hoàn tiền.
- `src/` chứa CLI, mã hóa, biên nhận, node và cổng giao dịch. `test/` chứa các kịch bản tự động. Các tài liệu trong `docs/` mô tả phiên bản trước, hãy dùng hướng dẫn ở đây để vận hành phiên bản hiện tại.

Node EVM nằm trong tiến trình của cổng giao dịch. API chỉ đưa ra trạng thái đã ghi block. Nó mô phỏng lệnh nhận tiền và kiểm tra block kế tiếp trước khi đưa giao dịch có khóa vào EVM. API tải tệp chỉ trả khóa cho chữ ký của Bob sau trạng thái `Paid`. Cơ chế này dựa trên node và cổng giao dịch trung thực, kết nối riêng, khóa phía người dùng được giữ kín, và ít nhất một đóng góp thiết lập Groth16 giữ bí mật. Ví demo và tệp khóa để dạng JSON cục bộ trong `.local`. Khi mô phỏng hai vai trò trên một máy, tách quyền đọc các tệp riêng nếu hai người dùng thật cùng truy cập.

Người có quyền đọc trực tiếp dữ liệu chuỗi riêng nhìn thấy khóa sau thanh toán. Bob có thể sao chép tệp sau khi nhận. Digest công khai cũng cho phép đoán các tệp có nội dung dễ đoán. Triển khai dùng đúng API riêng này để bảo vệ khóa trước thanh toán. Khi gửi `claim` lên mempool công khai, người đọc giao dịch chờ có thể thấy khóa trước khi giao dịch thành công.
