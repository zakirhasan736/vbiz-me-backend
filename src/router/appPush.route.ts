import { Router } from 'express'
import appPushController from '../controller/appPush.controller'
import authMiddleware from '../middlewares/authValidation'

const router = Router()

router.post('/devices', appPushController.registerDevice)
router.patch('/devices/prefs', appPushController.updateDevicePrefs)
router.post('/devices/test', appPushController.sendDeviceTest)
router.post('/devices/received', appPushController.acknowledgeReceived)

router.get('/connect/browser', authMiddleware.isAuthenticateUser, appPushController.connectBrowser)
router.post('/connect/login', appPushController.loginOwner)
router.post('/connect/browser/exchange', appPushController.exchangeBrowserConnect)
router.post('/connect/card', appPushController.connectCard)
router.post('/connect/phone', appPushController.connectPhone)
router.post('/connect/phone/verify', appPushController.verifyPhone)

router.get('/connections', appPushController.listConnections)
router.patch('/connections/:id', appPushController.updateConnection)
router.delete('/connections/:id', appPushController.deleteConnection)

router.get('/notifications', appPushController.listNotifications)
router.get('/caller-id/numbers', appPushController.listCallerIdNumbers)

router.post('/actions/announcement', appPushController.createAnnouncementAction)
router.post('/actions/one-on-one-reply', appPushController.replyOneOnOneAction)
router.post('/actions/reminder-done', appPushController.reminderDoneAction)

export default router
