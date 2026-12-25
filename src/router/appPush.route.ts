import { Router } from 'express'
import appPushController from '../controller/appPush.controller'
import authMiddleware from '../middlewares/authValidation'

const router = Router()

router.post('/devices', appPushController.registerDevice)
router.patch('/devices/prefs', appPushController.updateDevicePrefs)
router.post('/devices/test', appPushController.sendDeviceTest)
router.post('/devices/received', appPushController.acknowledgeReceived)

router.get('/connect/browser', authMiddleware.isAuthenticateUser, appPushController.connectBrowser)
router.post('/connect/refresh', appPushController.refreshSession)
router.post('/connect/disconnect', appPushController.disconnectOwner)
router.post('/connect/browser/exchange', appPushController.exchangeBrowserConnect)
router.post('/connect/card', appPushController.connectCard)
router.post('/connect/deferred', appPushController.recordDeferredCard)
router.post('/connect/deferred/claim', appPushController.claimDeferredCard)

router.get('/connections', appPushController.listConnections)
router.patch('/connections/:id', appPushController.updateConnection)
router.delete('/connections/:id', appPushController.deleteConnection)

router.get('/notifications', appPushController.listNotifications)
router.get('/caller-id/numbers', appPushController.listCallerIdNumbers)

router.post('/actions/announcement', appPushController.createAnnouncementAction)

export default router
