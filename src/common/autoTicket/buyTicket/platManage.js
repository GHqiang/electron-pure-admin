// 平台公共处理模块
import { PLAT_API_OBJ } from "@/common/index";
import svApi from "@/api/sv-api";
// 订单管理模块
import {
  mockDelay,
  formatErrInfo, // 格式化错误信息
  trial, // 重试方法
  sendWxPusherMessage,
  generateTicketImage,
  uploadBlobImage
} from "@/utils/utils";
import md5 from "@/utils/md5.js";
// 字典表（系统参数）
import { dictTable } from "@/store/dictTable";
// 换座出票完成事件名（与出票记录页共用）
import { TICKET_CODE_READY_EVENT } from "@/common/constant";
import { buildOnlyTicketCodeRecordPatch } from "@/common/autoTicket/buyTicket/common/manualSeatChange";
import {
  HAHA_SEAT_INFO_LIST_PARAMS,
  normalizeHahaSeatInfo,
  refreshHahaSeatInfo
} from "../../platform/hahaSeat.js";
const dictStore = dictTable();

// 省平台发货规则（平台推送）：
// 接单(startDeliver)后需延迟再调发货(deliver)，接单后 10 秒内发货会失败(success=false)
// 是否等待由字典项 shengDeliverDelayEnable 控制：1-开启等待，未配置/其它值/字典项停用-不等待
const SHENG_DELIVER_MIN_GAP = 10 * 1000; // 接单→发货最小间隔（毫秒）

export default class PlatCommon {
  constructor(order, logger, isTestOrder) {
    this.order = order;
    this.appFlag = order.app_name;
    this.logger = logger; // 日志模块
    this.isTestOrder = isTestOrder; // 是否测试订单
  }

  // 解锁座位(接单&解锁)
  async unlockSeatByPlat() {
    const {
      plat_name,
      id,
      bid,
      order_number,
      order_sn,
      is_lock_seat,
      supplierCode,
      lock_if
    } = this.order;
    let unlockRes;
    try {
      // 1、解锁座位
      if (plat_name === "lieren") {
        unlockRes = await this.unlockSeat({
          plat_name,
          order_number,
          inx: 1
        });
        // if (lock_if == 1) {
        //   unlockRes = { msg: "订单已锁座，无需解锁" };
        // } else {
        //   unlockRes = await this.unlockSeat({
        //     plat_name,
        //     order_number,
        //     inx: 1
        //   });
        // }
      } else if (plat_name === "sheng") {
        await this.startDeliver({
          plat_name,
          order_number,
          supplierCode
        });
        await mockDelay(2);
        unlockRes = await this.unlockSeat({
          plat_name,
          order_number,
          supplierCode,
          inx: 1
        });
      } else if (plat_name === "mangguo") {
        unlockRes = await this.unlockSeat({ plat_name, order_id: id, inx: 1 });
      } else if (plat_name === "mayi") {
        unlockRes = await this.unlockSeat({ plat_name, order_id: id, inx: 1 });
      } else if (plat_name === "yangcong") {
        unlockRes = await this.unlockSeat({ plat_name, order_id: id, inx: 1 });
      } else if (plat_name === "haha") {
        await this.startDeliver({ plat_name, bid });
        await mockDelay(2);
        // 哈哈座位在确认接单后才由平台回填 seatInfo，解锁前先刷新一次（2026-11-18）
        await this.refreshOrderSeat();
        unlockRes = await this.unlockSeat({
          plat_name,
          order_id: id,
          inx: 1
        });
      } else if (plat_name === "yinghuasuan") {
        if (is_lock_seat == 1) {
          unlockRes = await this.unlockSeat({
            plat_name,
            order_number: order_sn, // 取order_sn
            inx: 1
          });
        } else {
          unlockRes = {
            msg: "订单无需解锁"
          };
        }
      } else if (plat_name === "shoutu") {
        console.warn("守兔准备接单", { orderUUID: id });
        await this.startDeliver({ plat_name, orderUUID: id });
        await mockDelay(1);
        unlockRes = await this.unlockSeat({
          plat_name,
          order_id: id,
          inx: 1
        });
      } else if (plat_name === "mahua") {
        console.warn("麻花准备接单", { orderId: id });
        await this.startDeliver({ plat_name, orderId: id });
        await mockDelay(1);
        unlockRes = await this.unlockSeat({
          plat_name,
          order_id: id,
          inx: 1
        });
      } else if (plat_name === "piaosheng") {
        console.warn("票圣准备接单", { orderId: id });
        await this.startDeliver({ plat_name, orderId: id });
        await mockDelay(1);
        unlockRes = await this.unlockSeat({
          plat_name,
          order_id: id,
          inx: 1
        });
      }
      this.logger.infoSave("订单首次解锁座位完成");
      return unlockRes;
    } catch (error) {
      this.logger.infoSave("解锁座位失败准备试错", { error });
      // 试错3次，间隔3秒
      let params = {
        order_id: id,
        order_number,
        supplierCode,
        plat_name
      };
      let delayConfig = {
        lieren: [3, 3],
        mangguo: [3, 3],
        sheng: [3, 3],
        mayi: [60, 1],
        yangcong: [3, 3],
        haha: [3, 3],
        yinghuasuan: [3, 3],
        shoutu: [3, 3],
        mahua: [3, 3],
        piaosheng: [3, 3]
      };
      unlockRes = await trial(
        inx => this.unlockSeat({ ...params, inx }),
        delayConfig[plat_name][0],
        delayConfig[plat_name][1]
      );
      if (unlockRes) {
        this.logger.infoSave("订单首次解锁失败,试错后解锁成功");
      }
      return unlockRes;
    }
  }

  // 出票前刷新平台座位：座位可能在订单确认后才由平台下发（目前仅哈哈如此），
  // 拉单快照早于回填时 lockseat 为空，这里轮询刷新一次（2026-11-18）
  async refreshOrderSeat() {
    if (this.order?.plat_name !== "haha") return this.order?.lockseat || "";
    if (String(this.order?.lockseat || "").trim()) {
      return this.order.lockseat;
    }
    const orderNumber = this.order?.order_number;
    const { seatInfo, attempts } = await refreshHahaSeatInfo({
      fetchList: () =>
        PLAT_API_OBJ.haha.stayTicketingList(HAHA_SEAT_INFO_LIST_PARAMS, {
          // 刷新只等几秒，单次请求不沿用列表的 25 s 超时，避免拖住出票流程
          timeout: 8 * 1000
        }),
      orderNumber
    });
    const lockseat = normalizeHahaSeatInfo(seatInfo);
    if (lockseat) {
      this.order.lockseat = lockseat;
    }
    this.logger.infoSave("哈哈座位刷新结果", {
      order_number: orderNumber,
      seatInfo,
      lockseat,
      attempts
    });
    return lockseat;
  }

  // 确认接单
  async startDeliver({
    order_number,
    supplierCode,
    plat_name,
    bid,
    orderUUID,
    orderId
  }) {
    try {
      let params;
      if (plat_name === "sheng") {
        params = {
          orderCode: order_number,
          supplierCode
        };
      } else if (plat_name === "haha") {
        params = {
          bid
        };
      } else if (plat_name === "shoutu") {
        params = {
          orderUUID
        };
      } else if (plat_name === "mahua") {
        params = {
          orderId
        };
      } else if (plat_name === "piaosheng") {
        params = {
          orderId
        };
      }
      this.logger.infoSave("确认接单参数", { params });
      const res = await PLAT_API_OBJ[plat_name].confirmOrder(params);
      // 省平台：记录接单成功时刻，发货(deliver)前据此保证至少间隔 10 秒
      if (plat_name === "sheng" && res) {
        this.order.shengConfirmAt = Date.now();
      }
      this.logger.infoSave("确认接单返回", res);
      return res;
    } catch (error) {
      this.logger.errorSave("确认接单异常", { error });
    }
  }

  // 座位解锁
  async unlockSeat({
    plat_name,
    order_id,
    inx = 1,
    order_number: orderCode,
    supplierCode
  }) {
    try {
      let params;
      if (plat_name === "lieren") {
        params = {
          order_number: orderCode
        };
      } else if (plat_name === "sheng") {
        params = {
          orderCode,
          supplierCode
        };
      } else if (plat_name === "mangguo") {
        params = {
          order_id
        };
      } else if (plat_name === "mayi") {
        params = {
          tradeno: order_id
        };
      } else if (plat_name === "yangcong") {
        params = {
          tradeno: order_id
        };
      } else if (plat_name === "haha") {
        params = {
          id: order_id
        };
      } else if (plat_name === "yinghuasuan") {
        params = {
          order_sn: orderCode
        };
      } else if (plat_name === "shoutu") {
        const result = await PLAT_API_OBJ[plat_name].getIsUnlock({
          orderUUID: order_id
        });
        this.logger.infoSave("获取是否需要解锁返回", result);
        if (!result?.data?.isTppLock) {
          return {
            msg: "订单无需解锁"
          };
        }
        params = {
          orderUUID: order_id
        };
      } else if (plat_name === "mahua") {
        if (!this.order.lockseat) {
          // 获取锁座信息
          const res = await PLAT_API_OBJ[plat_name].queryOrderInfo({
            getOrderId: order_id
          });
          let buySeats = res?.rtnData?.buySeats;
          this.logger.infoSave("麻花接单后获取座位信息返回", res);
          this.order.lockseat = buySeats?.split(",").join(" ");
        }
        return {
          msg: "麻花订单无需解锁"
        };
      } else if (plat_name === "piaosheng") {
        if (!this.order.lockseat) {
          // 获取锁座信息
          const res = await PLAT_API_OBJ[plat_name].queryOrderInfo({
            getOrderId: order_id
          });
          let buySeats = res?.rtnData?.buySeats;
          this.logger.infoSave("票圣接单后获取座位信息返回", res);
          this.order.lockseat = buySeats?.split(",").join(" ");
        }
        return {
          msg: "票圣订单无需解锁"
        };
        // const result = await PLAT_API_OBJ[plat_name].getIsUnlock({
        //   orderId: order_id
        // });
        // this.logger.infoSave("获取是否需要解锁返回", result);
        // if (!result?.data?.isTppLock) {
        //   return {
        //     msg: "订单无需解锁"
        //   };
        // }
        params = {
          orderId: order_id
        };
      }

      this.logger.infoSave("解锁座位入参", params);
      const res = await PLAT_API_OBJ[plat_name].unlockSeat(params);
      this.logger.infoSave(`第${inx}次解锁座位成功`, res);
      return res;
    } catch (error) {
      // 守兔会有这种情况
      if (error?.msg?.includes("暂无锁座记录")) {
        return { msg: "无需解锁" };
      }
      if ((error?.msg || error?.message || "").includes("已经解锁")) {
        // 芒果偶尔会这样
        this.logger.infoSave(`第${inx}次解锁座位发现已解锁`, { error });
        return { msg: "已解锁" };
      }
      // 芒果座位会未锁从而无需解锁
      if (
        (error?.msg || error?.message || "").includes(
          "该座位未锁座成功，故无法解锁"
        )
      ) {
        this.logger.infoSave(`第${inx}次解锁座位发现座位无需解锁`, { error });
        return { msg: "无需解锁" };
      }
      // 哈哈偶尔会这样
      if (error?.msg === "当前订单座位没有被锁") {
        this.logger.infoSave(`第${inx}次解锁座位发现座位没有被锁`, { error });
        return { msg: "座位没有被锁" };
      }
      this.logger.errorSave(`第${inx}次解锁座位失败`, { error });
      return Promise.reject(error);
    }
  }

  // 上传取票码
  async submitTicketCode({
    qrcode,
    flag, // 2-异步上传
    logger, //日志记录实例
    orderInfo = {}
  }) {
    // 仅取票码模式（出票记录页「换座出票」触发）：票在影院渠道正常出，但**不回传平台**，
    // 取票码只落本机出票记录与日志，供人工取票（2026-10-23）。
    // 这里必须返回真值对象而不是 false：saveTicketRecord 以 submitRes 真假判定出票成败，
    // 返回假值会把记录写成 order_status=2（出票失败）、也存不进 qrcode。
    // 注意：本判断必须放在最前面——后面各平台分支会先生成/上传取票码图片，白跑一遍。
    // 判定同时看 orderInfo 和 this.order：个别渠道 submitQrcode 传的是裁剪过的对象，
    // 只认 orderInfo 会漏（普通订单两者都没有该标记，不受影响）
    if (orderInfo?.onlyTicketCode || this.order?.onlyTicketCode) {
      const orderNumber = orderInfo.order_number || this.order?.order_number;
      const platName = orderInfo.plat_name || this.order?.plat_name;
      const lockseat = this.order?.lockseat || orderInfo.lockseat || "";
      logger?.infoSave?.("仅取票码模式：跳过提交取票码", {
        order_number: orderNumber,
        plat_name: platName,
        qrcode
      });
      // 先写回本地出票记录再派发事件：页面收到事件会立即 searchData，
      // 如果先派发、后写库，列表会停留在「重新出票中/失败」和旧座位（2026-10-23）。
      // 异步取码（h5ume 等）也走这里，统一补 qrcode/status/座位，不再依赖各平台单独回写。
      const recordPatch = buildOnlyTicketCodeRecordPatch({
        orderNumber,
        platName,
        qrcode,
        lockseat
      });
      if (recordPatch) {
        try {
          await svApi.updateTicketRecord(recordPatch);
        } catch (error) {
          logger?.errorSave?.("仅取票码模式：写回出票记录失败", {
            order_number: orderNumber,
            plat_name: platName,
            error
          });
        }
      }
      // 取票码已经拿到，直接推给界面（同步/异步取码两条路径都会走到这里），
      // 不依赖列表轮询——影划算/票圣/麻花的记录字段与出票单号不一致，轮询容易落空
      if (qrcode) {
        window.dispatchEvent(
          new CustomEvent(TICKET_CODE_READY_EVENT, {
            detail: {
              order_number: orderNumber,
              plat_order_sn:
                orderInfo.plat_order_sn || this.order?.plat_order_sn || "",
              qrcode
            }
          })
        );
      }
      return {
        code: 0,
        msg: "仅取票码模式，未上传平台",
        onlyTicketCode: true
      };
    }
    const {
      plat_name,
      id: order_id,
      order_number,
      supplierCode,
      lockseat,
      order_sn
    } = orderInfo;
    // 不同平台参数处理
    let params;
    if (plat_name === "lieren") {
      params = {
        order_number,
        result: [
          {
            qpm: qrcode.split("|")[0],
            yzm: qrcode.split("|")?.[1] || ""
          }
        ],
        ticket_type: 2 // 取票方式
        // 1，猫眼淘票票取票机取票。
        // 2，影院专用取票机或前台取票。
        // 3，直接在入闸处扫码入闸进场观影。
      };
    } else if (plat_name === "sheng") {
      params = {
        orderCode: order_number, // 省APP的订单编号
        supplierCode: supplierCode,
        deliverInfos: JSON.stringify([{ code: qrcode }]), // 提交的时候转成文本，格式是JSON数组，可以多个取票码
        success: true // 是否成功 ，true，false需小写
        // message: "", // 出票失败原因，不能发货才有（失败的情况下一定要传）
        // desc: "" // 描述，允许空，换座信息也填在这里，如更换1排4座，1排5座
      };
    } else if (plat_name === "mangguo") {
      params = {
        order_id, // 省APP的订单编号
        tickets: JSON.stringify([
          {
            num: lockseat.split(" ").length,
            old_imgs: "",
            old_text_ycode: qrcode.split("|")?.[1] || "",
            text_info: qrcode.split("|")[0]
          }
        ]),
        seats: JSON.stringify(lockseat.split(" "))
      };
    } else if (plat_name === "mayi") {
      const { cinema_name, hall_name, film_name, show_time } = this.order;
      const blob = await generateTicketImage({ ...this.order, qrcode });
      const priKey = localStorage.getItem("mayiPlatSubToken");
      const merCode = localStorage.getItem("mayiPlatUserUUID");
      let uploadParams = {
        tradeno: order_number,
        merCode,
        time: Math.floor(Date.now() / 1000).toString(), // 秒级时间戳
        v: "1.0" // 接口版本
      };
      const sortedKeys = Object.keys(uploadParams).sort();
      let signStr = "";
      for (const key of sortedKeys) {
        if (key !== "sign") {
          // 排除sign参数
          signStr += `${key}=${uploadParams[key]}&`;
        }
      }
      signStr = signStr.slice(0, -1); // 移除末尾&
      const sign = md5.hex_md5(signStr + priKey);

      // 添加签名
      uploadParams.sign = sign;
      const fileUrl = await uploadBlobImage({
        blob,
        url: "https://piao.mayiufu.com/open/api/order/uploadPicture",
        params: uploadParams,
        plat_name,
        logger
      });
      if (!fileUrl) {
        logger.infoSave("蚂蚁获取取票码图片失败,需手动上传");
        sendWxPusherMessage({
          orderInfo: this.order,
          transferTip: "蚂蚁获取取票码图片失败,需手动上传",
          failReason: "蚂蚁获取取票码图片失败,需手动上传"
        });
        return { code: 1, msg: "蚂蚁获取取票码图片失败,需手动上传" };
      }
      params = {
        tradeno: order_number, // 蚂蚁APP的订单编号
        ticketCode: JSON.stringify([
          {
            picUrl: fileUrl || "", // 待补充
            ticketCode: qrcode
          }
        ])
      };
    } else if (plat_name === "yangcong") {
      params = {
        tradeno: order_id, // 蚂蚁APP的订单编号
        ticketCodeUrls: "",
        ticketCodes: qrcode
      };
    } else if (plat_name === "yinghuasuan") {
      const blob = await generateTicketImage({ ...this.order, qrcode });
      let fileUrl = "";
      if (blob) {
        fileUrl = await uploadBlobImage({
          blob,
          url: "https://up-hub-img.yinghuasuan.com/api/upload_img",
          params: {
            event: "order",
            event_data: order_sn
          },
          plat_name,
          logger
        });
      }
      params = {
        order_sn,
        ticket_code: qrcode,
        ticket_image: fileUrl || " ", // 需传图片url
        real_seat_no: lockseat.split(" ").join(","),
        entry_method: 0
      };
    } else if (plat_name === "shangzhan") {
      params = {
        order_sn: order_number,
        order_status: "9", // 出票状态（3：出票失败 9：出票成功）
        // cancel_reason: "", // 出票失败原因（出票失败必传）
        ticket_list: [
          {
            ticket_code: qrcode.split("|")[0],
            ticket_msg_code: qrcode.split("|")?.[1] || ""
          }
        ]
      };
    } else if (plat_name === "haha") {
      const { bid, cinema_name, hall_name, film_name, show_time } = this.order;
      const blob = await generateTicketImage({ ...this.order, qrcode });
      const fileUrl = await uploadBlobImage({
        blob,
        url: "https://hahapiao.cn/api/Synchro/upload",
        params: {
          orderId: order_id
        },
        plat_name,
        logger
      });
      if (!fileUrl) {
        logger.infoSave("哈哈获取取票码图片失败,需手动上传");
        sendWxPusherMessage({
          orderInfo: this.order,
          transferTip: "哈哈获取取票码图片失败,需手动上传",
          failReason: "哈哈获取取票码图片失败,需手动上传"
        });
        return { code: 1, msg: "哈哈获取取票码图片失败,需手动上传" };
      }
      let imgIndex = md5.hex_md5(fileUrl); // 图片的md5值
      params = {
        oid: order_id,
        bid,
        seat: lockseat.split(" "),
        info: lockseat.split(" ").map((item, inx) => {
          if (inx === 0) {
            return {
              img: fileUrl || " ", // 传空格可以成功
              num: qrcode.split("|")[0],
              code: qrcode.split("|")[1],
              imgIndex, // 传空格可以成功
              // isChai: false,
              // blob: "",
              seat: lockseat.split(" "),
              comparison: {
                movie: film_name,
                movieStatus: 1,
                showTime: show_time,
                showTimeStatus: 1,
                seat: lockseat.split(" "),
                seatStatus: 1,
                cinema: cinema_name,
                cinemaStatus: 1,
                hall: hall_name,
                hallStatus: 1
              }
            };
          } else {
            return {
              img: "",
              num: "",
              code: "",
              imgIndex: null
            };
          }
        }),
        seat_type: 0,
        ticket_type: 1,
        // ocr_code: [qrcode],
        recogniseSeat: lockseat.split(" ").map(item => ({
          oldSeat: item,
          newSeat: item,
          imgIndex
        }))
      };
    } else if (plat_name === "shoutu") {
      const blob = await generateTicketImage({ ...this.order, qrcode });
      const fileUrl = await uploadBlobImage({
        blob,
        url: "https://gw.taototo.cn/movie/api/ticket/ticketImgUpload",
        params: {
          orderUUID: order_id,
          userUUID: window.localStorage.getItem("shoutuPlatUserUUID") || ""
        },
        plat_name,
        logger
      });
      if (!fileUrl) {
        logger.infoSave("守兔获取取票码图片失败,需手动上传");
        sendWxPusherMessage({
          orderInfo: this.order,
          transferTip: "守兔获取取票码图片失败,需手动上传",
          failReason: "守兔获取取票码图片失败,需手动上传"
        });
        return { code: 1, msg: "守兔获取取票码图片失败,需手动上传" };
      }
      // 提交前校验，不确定是否需要先注释
      // await PLAT_API_OBJ[plat_name].checkOrder({
      //   orderUUID: order_id
      // });
      params = {
        json: JSON.stringify({
          orderUUID: order_id,
          orderTicketCodeList: [
            {
              code: qrcode,
              // realSeat: "6排11座(列),6排10座(列),6排9座(列)",
              realSeat: lockseat
                .split(" ")
                .map(item => item + "(列)")
                .join(","),
              splitType: 0,
              // realSeatIndexList: [
              //   { column: "11", row: "6" },
              //   { column: "10", row: "6" },
              //   { column: "9", row: "6" }
              // ],
              realSeatIndexList: lockseat.split(" ").map(item => ({
                column: item.split("排")[1].split("座")[0],
                row: item.split("排")[0]
              })),
              id: 0
            }
          ],
          realSeat: "",
          deleteImageStr: "",
          userUUID: window.localStorage.getItem("shoutuPlatUserUUID"),
          isChangeSeat: 0
        })
      };
    } else if (plat_name === "mahua") {
      const blob = await generateTicketImage({ ...this.order, qrcode });
      const fileUrl = await uploadBlobImage({
        blob,
        url: "https://openapi.quanma51.com/api/user-server/user/common/img/uploadAndIdentify",
        params: {},
        plat_name,
        logger
      });
      if (!fileUrl) {
        logger.infoSave("麻花获取取票码图片失败,需手动上传");
        sendWxPusherMessage({
          orderInfo: this.order,
          transferTip: "麻花获取取票码图片失败,需手动上传",
          failReason: "麻花获取取票码图片失败,需手动上传"
        });
        return { code: 1, msg: "麻花获取取票码图片失败,需手动上传" };
      }
      params = {
        getOrderId: order_id,
        imgInfo: [
          {
            url: fileUrl,
            info: qrcode,
            code: qrcode.split("|")?.[1] || "",
            ticketPassword: "",
            getTicketType: 0,
            maySeats: lockseat.split(" ").map(item => ({
              show: true,
              maySeats: item
            })),
            realmaySeats: lockseat.split(" ").map(item => ({
              show: true,
              maySeats: item
            })),
            seats: lockseat.split(" "),
            entryType: 0
          }
        ]
      };
    } else if (plat_name === "piaosheng") {
      const blob = await generateTicketImage({ ...this.order, qrcode });
      const fileUrl = await uploadBlobImage({
        blob,
        url: "https://openapi.piaosheng.top/api/user-server/user/common/img/uploadAndIdentify",
        params: {},
        plat_name,
        logger
      });
      if (!fileUrl) {
        logger.infoSave("票圣获取取票码图片失败,需手动上传");
        sendWxPusherMessage({
          orderInfo: this.order,
          transferTip: "票圣获取取票码图片失败,需手动上传",
          failReason: "票圣获取取票码图片失败,需手动上传"
        });
        return { code: 1, msg: "票圣获取取票码图片失败,需手动上传" };
      }
      params = {
        getOrderId: order_id,
        imgInfo: [
          {
            url: fileUrl,
            info: qrcode,
            code: qrcode.split("|")?.[1] || "",
            ticketPassword: "",
            getTicketType: 0,
            maySeats: lockseat.split(" ").map(item => ({
              show: true,
              maySeats: item
            })),
            realmaySeats: lockseat.split(" ").map(item => ({
              show: true,
              maySeats: item
            })),
            seats: lockseat.split(" "),
            entryType: 0
          }
        ]
      };
    }
    try {
      logger.infoSave("提交出票码参数", params);
      // if (this.isTestOrder) {
      //   logger.warn("测试单暂不上传");
      //   return;
      // }
      // 省平台：接单后需延迟再发货，不足最小间隔则补足（10 秒内发货接口返回失败）
      if (plat_name === "sheng") {
        await this._waitShengDeliverGap(logger);
      }
      const res = await PLAT_API_OBJ[plat_name].submitTicketCode(params);
      logger.infoSave("提交出票码返回", res);
      return res;
    } catch (error) {
      let err_info = formatErrInfo(error);
      logger.errorSave("提交出票码异常", err_info);
      // 异步提交需更新出票记录信息
      if (flag === 2) {
        svApi.updateTicketRecord({
          whereObj: {
            order_number,
            plat_name
          },
          updateObj: {
            err_msg: "系统延迟后提交出票码异常",
            err_info
          }
        });
      }
      return {
        error: err_info
      };
    }
  }

  /**
   * 省平台「接单后延迟发货」是否开启（字典项 shengDeliverDelayEnable）
   * 字典值 1-开启；未配置/非 1/字典项停用均视为关闭（宽松 == 兼容字符串 "1"）
   * @returns {boolean} 是否开启等待
   */
  _isShengDeliverDelayEnabled() {
    return dictStore.dictInfo.shengDeliverDelayEnable == 1;
  }

  /**
   * 省平台发货前补足"接单→发货"最小间隔
   * 平台规则：接单(startDeliver)后需延迟再调发货(deliver)，10 秒内发货接口返回失败
   * 说明：
   * 1. 字典开关 shengDeliverDelayEnable 关闭时不等待（等同改造前的线上行为）
   * 2. 未记录接单时刻（重新出票 isAgain 未走接单流程）时不额外等待
   * @param {Object} logger - 日志实例
   */
  async _waitShengDeliverGap(logger) {
    if (!this._isShengDeliverDelayEnabled()) return;
    const confirmAt = this.order?.shengConfirmAt;
    if (!confirmAt) return;
    const waitMs = SHENG_DELIVER_MIN_GAP - (Date.now() - confirmAt);
    if (waitMs <= 0) return;
    // mockDelay 单位是秒，向上取整确保满足最小间隔
    const waitSec = Math.ceil(waitMs / 1000);
    logger.infoSave("省平台接单后延迟发货等待", { waitSec, confirmAt });
    await mockDelay(waitSec);
  }

  // 申请换座
  // 返回值：
  //   true                    - 申请换座成功（平台已受理）
  //   { retryLock: true }     - 平台返回"有原座"，原座可能已释放，建议重新锁座继续出票
  //   false                   - 其他失败
  async applyChangeSeat({ logger }) {
    const { plat_name, order_number, supplierCode } = this.order;
    // 仅取票码模式：整单不碰平台，锁座失败也不申请换座（否者平台会介入换座/取消）
    if (this.order?.onlyTicketCode) {
      logger?.info?.("仅取票码模式：跳过申请换座");
      return false;
    }
    let params;
    try {
      // 省平台：仅 changeSeat === 0 时允许申请换座
      if (plat_name === "sheng" && this.order.changeSeat !== 0) {
        logger.info("省平台订单不允许换座，changeSeat:", this.order.changeSeat);
        return false;
      }
      if (plat_name === "lieren") {
        params = {
          order_number
        };
      } else if (plat_name == "sheng") {
        params = {
          orderCode: order_number,
          supplierCode: supplierCode
        };
      }
      logger.infoSave("申请换座入参", params);
      const res = await PLAT_API_OBJ[plat_name].applySeatChange(params);
      logger.infoSave("申请换座返回", res);
      // 申请换座成功，推送消息提醒用户关注该订单换座结果，如有问题及时手动介入处理
      sendWxPusherMessage({
        orderInfo: this.order,
        transferTip: "订单已申请换座，请关注换座结果，如有问题及时手动介入处理",
        failReason: "已发起换座申请，等待平台处理"
      });
      return true;
    } catch (error) {
      // 猎人/省平台返回"有原座"：表示原座当前可锁（之前锁失败可能是座位被临时占用，现已释放）
      // 此时不应转单，应重新锁座继续出票流程
      const errMsg = formatErrInfo(error);
      const isHasOriginalSeat =
        typeof errMsg === "string" && errMsg.includes("有原座");
      if (isHasOriginalSeat) {
        logger.infoSave(
          '申请换座返回"有原座"，原座可能已释放，建议重新锁座继续出票',
          { error }
        );
        return { retryLock: true };
      }
      logger.errorSave("降级-申请换座-异常", { error });
      sendWxPusherMessage({
        orderInfo: this.order,
        transferTip: "订单申请换座异常，请关注该订单，如有问题及时手动介入处理",
        failReason: "申请换座异常：" + formatErrInfo(error)
      });
      return false;
    }
  }

  // 平台转单
  async orderTransferByPlat(errMsg, errInfo) {
    // 仅取票码模式：不向平台发起转单/取消，平台侧订单任其自然超时（本来就不回传）。
    // 返回 undefined 与现有失败分支一致，避免上层把返回值误当成出票结果。
    if (this.order?.onlyTicketCode) {
      return;
    }
    const { plat_name, id, order_number, supplierCode, order_sn } = this.order;
    try {
      let params;
      if (plat_name === "lieren") {
        params = {
          order_number,
          confirm: 1
        };
      } else if (plat_name === "sheng") {
        function getRandomCancelReason() {
          const reasons = ["r1", "r2", "r3"];
          const randomIndex = Math.floor(Math.random() * reasons.length);
          return reasons[randomIndex];
        }
        params = {
          orderCode: order_number,
          supplierCode: supplierCode,
          reason: "价格过低无法出票",
          // r1.价格报错,错误(自动和手动)r2.不支持用券r3.其他问题
          cancelReason: getRandomCancelReason()
        };
      } else if (plat_name === "mangguo") {
        params = {
          order_id: id,
          remark: "渠道无法出票"
        };
      } else if (plat_name === "mayi") {
        params = {
          tradeno: id,
          picUrl: "", // 凭证图片
          reason: "",
          type: "no_match_seat"
        };
      } else if (plat_name === "yangcong") {
        params = {
          tradeno: id
        };
      } else if (plat_name === "haha") {
        params = {
          id: id,
          reasonId: 9,
          text: "其他-"
        };
      } else if (plat_name === "yinghuasuan") {
        params = {
          order_sn,
          close_cause: "座位被占",
          is_appeal: 2,
          extra_close_cause: "无最优座位"
        };
      } else if (plat_name === "shangzhan") {
        params = {
          order_sn: order_number,
          order_status: "3", // 出票状态（3：出票失败 9：出票成功）
          cancel_reason: "价格过低无法出票" // 出票失败原因（出票失败必传）
        };
      } else if (plat_name === "shoutu") {
        params = {
          orderUUID: id,
          operatorId: window.localStorage.getItem("shoutuPlatUserUUID") || "",
          userUUID: window.localStorage.getItem("shoutuPlatUserUUID") || "",
          clientType: 2,
          reason: "" // 出票失败原因
        };
      } else if (plat_name === "mahua") {
        params = {
          getOrderId: id,
          note: "优惠库存不足",
          reason: ""
        };
      } else if (plat_name === "piaosheng") {
        params = {
          getOrderId: id,
          note: "座位被占",
          reason: ""
        };
      }
      this.logger.warn("转单参数", params);
      const res = await PLAT_API_OBJ[plat_name].transferOrder(params);
      this.logger.infoSave("降级-转单-成功", { res });
      sendWxPusherMessage({
        orderInfo: this.order,
        transferTip: "自动转单处于开启状态,已转单无需处理",
        failReason: `${errMsg}——${errInfo}`
      });
      let { supplier_end_price, tpp_price, ticket_num } = this.order;
      // 洋葱转单是原价的百分之三
      if (["yangcong", "mayi"].includes(plat_name) && tpp_price) {
        supplier_end_price = tpp_price;
      }
      let transfer_fee = 0;
      transfer_fee = (
        (Number(supplier_end_price) * 100 * Number(ticket_num) * 3) /
        10000
      ).toFixed(2);
      this.logger.warn("转单手续费", transfer_fee);
      return { transfer_fee };
    } catch (error) {
      this.logger.infoSave("转单原因", {
        errMsg,
        errInfo
      });
      this.logger.errorSave("降级-转单-异常", formatErrInfo(error));
      sendWxPusherMessage({
        orderInfo: this.order,
        transferTip: "自动转单开启，转单失败，需手动出票或者转单",
        failReason: `${errMsg}——${errInfo}`
      });
    }
  }
}
