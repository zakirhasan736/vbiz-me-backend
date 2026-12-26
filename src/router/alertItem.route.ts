import { Router } from 'express'
import alertItemController from '../controller/alertItem.controller'
import authMiddleware from '../middlewares/authValidation'

const router = Router()

router.get('/item', authMiddleware.isAuthenticateUser, alertItemController.getItem)

export default router
